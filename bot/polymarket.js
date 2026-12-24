'use strict';

/**
 * Polymarket US cross-venue feed via https://gateway.polymarket.us
 * Looks up BTC up/down markets; returns null when none are listed.
 */

const axios = require('axios');

class PolymarketFeed {
  constructor(state, config) {
    this.state = state;
    this.config = config;
    this.gateway = config.POLYMARKET_US_GATEWAY || 'https://gateway.polymarket.us';
    this.cache = {};
    this.cacheTTL = 4000;
    this.pollInterval = null;
    this.running = false;
    this.slotDuration = config.SLOT_DURATION || 900;
    this._marketIndex = [];
    this._indexRefreshedAt = 0;
  }

  start() {
    this.running = true;
    this.state.updateConnection('polymarket', false);
    this.pollInterval = setInterval(() => this.pollActiveMarkets(), 4000);
    console.log(`[PolymarketFeed] Polymarket US gateway ${this.gateway} (4s poll)`);
  }

  stop() {
    this.running = false;
    if (this.pollInterval) clearInterval(this.pollInterval);
  }

  getSlug(closeTimeMs) {
    const slotStartSec = Math.floor((closeTimeMs - this.slotDuration * 1000) / 1000);
    const rounded = Math.floor(slotStartSec / this.slotDuration) * this.slotDuration;
    const prefix = this.slotDuration === 300 ? '5m' : '15m';
    return `btc-updown-${prefix}-${rounded}`;
  }

  async _refreshIndex() {
    if (Date.now() - this._indexRefreshedAt < 30000 && this._marketIndex.length) {
      return this._marketIndex;
    }
    try {
      const resp = await axios.get(`${this.gateway}/v1/markets`, {
        params: { limit: 200, active: true },
        timeout: 6000,
      });
      this._marketIndex = resp.data?.markets || [];
      this._indexRefreshedAt = Date.now();
    } catch (err) {
      console.warn(`[PolymarketFeed] Index refresh failed: ${err.message}`);
    }
    return this._marketIndex;
  }

  _isBtcUpDown(market) {
    const text = `${market.slug || ''} ${market.question || ''} ${market.description || ''}`.toLowerCase();
    return (
      text.includes('btc') || text.includes('bitcoin')
    ) && (
      text.includes('up') || text.includes('down') || text.includes('updown') || text.includes('15m') || text.includes('15-min')
    );
  }

  _quotesFromMarket(market) {
    const sides = market.marketSides || [];
    let up = null;
    let down = null;
    for (const side of sides) {
      const label = `${side.description || ''} ${side.identifier || ''}`.toLowerCase();
      const price = Number(side.price);
      if (!Number.isFinite(price)) continue;
      if (label.includes('up') || label.includes('yes') || side.long === true) {
        if (up === null || label.includes('up')) up = price;
      }
      if (label.includes('down') || label.includes('no') || side.long === false) {
        if (down === null || label.includes('down')) down = price;
      }
    }

    // outcomePrices fallback ["up","down"]
    if ((up === null || down === null) && market.outcomePrices) {
      try {
        const prices = typeof market.outcomePrices === 'string'
          ? JSON.parse(market.outcomePrices)
          : market.outcomePrices;
        if (Array.isArray(prices) && prices.length >= 2) {
          up = up ?? Number(prices[0]);
          down = down ?? Number(prices[1]);
        }
      } catch (_) { /* ignore */ }
    }

    if (!Number.isFinite(up) || !Number.isFinite(down)) return null;
    return {
      upBuy: up,
      upSell: up,
      upMid: up,
      downBuy: down,
      downSell: down,
      downMid: down,
      combinedMid: up + down,
    };
  }

  async fetchPrice(closeTimeMs) {
    const slug = this.getSlug(closeTimeMs);
    const cached = this.cache[slug];
    if (cached && Date.now() - cached.fetchedAt < this.cacheTTL) {
      return cached.data;
    }

    try {
      // Direct slug lookup first
      let market = null;
      try {
        const bySlug = await axios.get(`${this.gateway}/v1/markets`, {
          params: { slug, limit: 5 },
          timeout: 5000,
        });
        const list = bySlug.data?.markets || [];
        market = list.find((m) => m.slug === slug) || list.find((m) => this._isBtcUpDown(m)) || null;
      } catch (_) { /* continue */ }

      if (!market) {
        const index = await this._refreshIndex();
        market = index.find((m) => m.slug === slug)
          || index.find((m) => this._isBtcUpDown(m) && !m.closed)
          || null;
      }

      if (!market) {
        if (!this._lastMissLog || Date.now() - this._lastMissLog > 60000) {
          console.log(`[PolymarketFeed] No BTC up/down market on Polymarket US for slug ${slug}`);
          this._lastMissLog = Date.now();
        }
        this.state.updateConnection('polymarket', false);
        return null;
      }

      const quotes = this._quotesFromMarket(market);
      if (!quotes) return null;

      const result = {
        ...quotes,
        slug: market.slug || slug,
        source: 'polymarket_us',
        gateway: this.gateway,
        marketId: market.id,
        fetchedAt: Date.now(),
      };

      this.cache[slug] = { data: result, fetchedAt: Date.now() };
      this.state.updateConnection('polymarket', true);
      if (this.state.polymarketCache) {
        this.state.polymarketCache[slug] = result;
      }
      return result;
    } catch (err) {
      this.state.updateConnection('polymarket', false);
      return null;
    }
  }

  getCachedPrice(closeTimeMs) {
    const slug = this.getSlug(closeTimeMs);
    const cached = this.cache[slug];
    if (cached && Date.now() - cached.fetchedAt < this.cacheTTL * 2) return cached.data;
    // Any fresh BTC up/down quote as prior
    for (const entry of Object.values(this.cache)) {
      if (entry?.data?.source === 'polymarket_us' && Date.now() - entry.fetchedAt < 8000) {
        return entry.data;
      }
    }
    return null;
  }

  async pollActiveMarkets() {
    if (!this.running) return;
    const markets = this.state.activeMarkets || [];
    const closeTimes = [...new Set(markets.map((m) => m.closeTime).filter(Boolean))];
    if (closeTimes.length === 0) {
      // Keep index warm even without Kalshi markets
      await this._refreshIndex();
      return;
    }
    for (const closeTime of closeTimes.slice(0, 5)) {
      await this.fetchPrice(closeTime);
    }
  }
}

module.exports = PolymarketFeed;
