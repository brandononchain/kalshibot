/**
 * CoinbasePriceFeed — 1s BTC-USD ticks for toxic-flow defense.
 */

const BaseSkill = require('../../core/base-skill');
const CoinbaseFeed = require('../../../bot/coinbase-feed');

class CoinbasePriceFeed extends BaseSkill {
  constructor() {
    super({
      name: 'coinbase-price-feed',
      description: 'Coinbase BTC-USD ticker for adverse-selection / jump cancel',
      domain: 'market-data',
      capabilities: ['get-coinbase-price'],
      dependencies: ['state-manager'],
    });
    this.feed = null;
  }

  async initialize(context) {
    await super.initialize(context);
    this.feed = new CoinbaseFeed();
  }

  async start() {
    await super.start();
    this.feed.start();
    this.feed.on('tick', ({ price, bid, ask, ts }) => {
      const state = this.context.registry.get('state-manager').botState;
      state.btcPrice.coinbase = price;
      state.btcPrice.coinbaseBid = bid;
      state.btcPrice.coinbaseAsk = ask;
      state.btcPrice.lastUpdate = ts;
      const maker = this.context.registry.get('maker-quoter');
      if (maker?.onCoinbaseTick) maker.onCoinbaseTick({ price, ts });
    });
  }

  async handleTask(task) {
    if (task.action === 'get-coinbase-price') {
      return { price: this.feed.getPrice(), lastUpdate: this.feed.lastUpdate };
    }
    throw new Error(`Unknown action: ${task.action}`);
  }

  getFeed() {
    return this.feed;
  }

  async stop() {
    if (this.feed) this.feed.stop();
    await super.stop();
  }
}

module.exports = CoinbasePriceFeed;
