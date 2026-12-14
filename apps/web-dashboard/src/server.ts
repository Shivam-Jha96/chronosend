import http from 'node:http';
import {
  createDefaultDashboardState,
  isValidTimeZone,
  type DashboardRoute,
  type DashboardViewState
} from './models.js';
import { CONTENT_SECURITY_POLICY, renderDashboardAppHtml } from './renderer.js';

export interface WebDashboardServerOptions {
  stateProvider?: (route: DashboardRoute, url: URL) => DashboardViewState | Promise<DashboardViewState>;
  initialState?: DashboardViewState;
}

const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'Content-Security-Policy': CONTENT_SECURITY_POLICY,
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'strict-origin-when-cross-origin'
};

function resolveRoute(pathname: string): DashboardRoute | null {
  switch (pathname) {
    case '/':
      return 'overview';
    case '/channels':
      return 'channels';
    case '/calendar':
      return 'calendar';
    case '/bulk-csv':
      return 'bulk-csv';
    case '/billing':
      return 'billing';
    default:
      return null;
  }
}

function sendJson(
  res: http.ServerResponse,
  statusCode: number,
  body: Record<string, unknown>
): void {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    ...SECURITY_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(payload);
}

function sendHtml(
  res: http.ServerResponse,
  statusCode: number,
  html: string
): void {
  res.writeHead(statusCode, {
    ...SECURITY_HEADERS,
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(html);
}

export function createWebDashboardServer(
  options: WebDashboardServerOptions = {}
): http.Server {
  return http.createServer(async (req, res) => {
    try {
      const method = req.method ?? 'GET';
      if (method !== 'GET' && method !== 'HEAD') {
        sendJson(res, 405, { error: 'Method Not Allowed' });
        return;
      }

      const rawUrl = req.url ?? '/';
      const parsedUrl = new URL(rawUrl, 'http://localhost');
      const pathname = parsedUrl.pathname;

      if (pathname === '/health') {
        sendJson(res, 200, { status: 'ok', service: 'web-dashboard' });
        return;
      }

      const route = resolveRoute(pathname);
      if (!route) {
        sendJson(res, 404, { error: 'Not Found' });
        return;
      }

      let state: DashboardViewState;
      if (options.stateProvider) {
        state = await options.stateProvider(route, parsedUrl);
      } else {
        const base = options.initialState ?? createDefaultDashboardState(route);
        const channelId = parsedUrl.searchParams.get('channelId') ?? undefined;
        const status = parsedUrl.searchParams.get('status') ?? undefined;
        const searchQuery = parsedUrl.searchParams.get('q') ?? undefined;
        const requestedTz = parsedUrl.searchParams.get('tz') ?? undefined;
        const timeZone =
          requestedTz && isValidTimeZone(requestedTz) ? requestedTz : base.timeZone;

        state = {
          ...base,
          activeRoute: route,
          timeZone,
          calendarFilters: {
            ...base.calendarFilters,
            ...(channelId !== undefined ? { channelId } : {}),
            ...(status !== undefined ? { status } : {}),
            ...(searchQuery !== undefined ? { searchQuery } : {}),
            timeZone
          }
        };
      }

      const html = renderDashboardAppHtml(state);
      sendHtml(res, 200, html);
    } catch {
      sendJson(res, 500, { error: 'Internal Server Error' });
    }
  });
}
