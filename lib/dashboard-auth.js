'use strict';

/**
 * Token / basic auth middleware for dashboard control routes.
 */

function parseBasic(header) {
  if (!header || !header.startsWith('Basic ')) return null;
  try {
    const decoded = Buffer.from(header.slice(6), 'base64').toString('utf8');
    const idx = decoded.indexOf(':');
    if (idx < 0) return null;
    return { user: decoded.slice(0, idx), pass: decoded.slice(idx + 1) };
  } catch (_) {
    return null;
  }
}

function createDashboardAuth(config = {}) {
  const token = config.DASHBOARD_TOKEN || process.env.DASHBOARD_TOKEN || '';
  const basicUser = config.DASHBOARD_USER || process.env.DASHBOARD_USER || '';
  const basicPass = config.DASHBOARD_PASS || process.env.DASHBOARD_PASS || '';
  const required = Boolean(token || (basicUser && basicPass));

  function isAuthorized(req) {
    if (!required) return false;

    const headerToken = req.headers['x-dashboard-token']
      || req.headers['x-api-token']
      || (req.headers.authorization?.startsWith('Bearer ')
        ? req.headers.authorization.slice(7)
        : null);
    if (token && headerToken && headerToken === token) return true;

    const q = req.query?.token;
    if (token && q && q === token) return true;

    if (basicUser && basicPass) {
      const basic = parseBasic(req.headers.authorization || '');
      if (basic && basic.user === basicUser && basic.pass === basicPass) return true;
    }
    return false;
  }

  function requireAuth(req, res, next) {
    if (!required) {
      return res.status(401).json({
        error: 'unauthorized',
        message: 'Set DASHBOARD_TOKEN or DASHBOARD_USER/DASHBOARD_PASS to enable control routes',
      });
    }
    if (!isAuthorized(req)) {
      res.set('WWW-Authenticate', 'Basic realm="kalshibot"');
      return res.status(401).json({ error: 'unauthorized' });
    }
    return next();
  }

  function socketAuthorized(handshake) {
    if (!required) return false;
    const auth = handshake.auth || {};
    const headers = handshake.headers || {};
    if (token && (auth.token === token || headers['x-dashboard-token'] === token)) return true;
    if (basicUser && basicPass) {
      const basic = parseBasic(headers.authorization || '');
      if (basic && basic.user === basicUser && basic.pass === basicPass) return true;
    }
    return false;
  }

  return {
    required,
    requireAuth,
    isAuthorized,
    socketAuthorized,
  };
}

module.exports = { createDashboardAuth, parseBasic };
