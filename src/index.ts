import path from 'node:path';
import crypto from 'node:crypto';
import type { Logger, Plugin, ResolvedConfig, ViteDevServer } from 'vite';
import { writeFileIfChanged } from './internal/fs';
import { publicRoute, sendAsset } from './internal/server';

const PLUGIN_NAME = 'vite-plugin-firebase-messaging-sw';
const TAG = '[fcm-sw]';

const DEFAULTS = {
  filename: 'firebase-messaging-sw.js',
  firebaseCompatVersion: '9.22.2',
} as const;

// ----------------- types -----------------

export type FirebaseConfig = {
  apiKey: string;
  authDomain: string;
  projectId: string;
  storageBucket: string;
  messagingSenderId: string;
  appId: string;
  measurementId?: string;
};

export type FcmContext = {
  mode: 'development' | 'production';
  command: 'serve' | 'build';
  config: ResolvedConfig;
};

export type FcmAnalytics = {
  impressionUrl?: string;
  openUrl?: string;
  srcParam?: string;
  cidParam?: string;
  srcValue?: string;
};

export type FcmSwOptions = {
  /** Mirror the SW to this directory on disk (relative to root). */
  outputDir?: string;
  /** Output filename. Defaults to `"firebase-messaging-sw.js"`. */
  filename?: string;
  /** Firebase compat CDN version. Defaults to `"9.22.2"`. */
  firebaseCompatVersion?: string;
  /** Firebase web config, or a function resolving it from the build context. */
  firebase: FirebaseConfig | ((ctx: FcmContext) => FirebaseConfig);
  meta?: { appEnv?: string; target?: string };
  analytics?: FcmAnalytics;
  /** Minify the generated SW. Defaults to `true` in production builds. */
  minify?: boolean;
  /** Final transform over the generated SW source. */
  transform?: (code: string) => string;
};

type ResolvedAnalytics = Required<FcmAnalytics>;
type FirebaseEnvCfg = Record<string, string | undefined>;

// ----------------- helpers -----------------

const nowISO = (): string => new Date().toISOString();
const sha256 = (input: string): string => crypto.createHash('sha256').update(input).digest('hex');

/** Escape a value for safe interpolation into a double-quoted/backtick JS string. */
const esc = (s: string): string => s.replace(/\\/g, '\\\\').replace(/`/g, '\\`').replace(/"/g, '\\"');

/**
 * Light, dependency-free minifier for the generated template only. It strips
 * block comments and collapses whitespace, but deliberately does NOT touch line
 * (`//`) comments — that would corrupt the `https://` CDN URLs in `importScripts`.
 */
function minifyTemplate(code: string): string {
  return (
    code
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/[ \t]+/g, ' ')
      .replace(/\n\s*\n/g, '\n')
      .replace(/\n\s+/g, '\n')
      .trim() + '\n'
  );
}

function validateFirebaseConfig(cfg: FirebaseEnvCfg): asserts cfg is Record<string, string> {
  const required = ['apiKey', 'authDomain', 'projectId', 'storageBucket', 'messagingSenderId', 'appId'] as const;
  const missing = required.filter((key) => !cfg[key]);
  if (missing.length) {
    throw new Error(`Missing Firebase config field(s): ${missing.join(', ')}`);
  }
}

// ----------------- template -----------------

function buildSwTemplate(meta: {
  appEnv: string;
  target: string;
  swVersion: string;
  generatedAt: string;
  firebase: FirebaseConfig;
  analytics: ResolvedAnalytics;
  compatVersion: string;
}): string {
  const { appEnv, target, swVersion, generatedAt, firebase, analytics, compatVersion } = meta;

  return `/* Auto-generated at ${generatedAt} */
importScripts("https://www.gstatic.com/firebasejs/${compatVersion}/firebase-app-compat.js");
importScripts("https://www.gstatic.com/firebasejs/${compatVersion}/firebase-messaging-compat.js");

(function(){
  const log  = (...a)=>{ try{ console.log("[FIREBASE SW]", ...a);}catch{} };
  const warn = (...a)=>{ try{ console.warn("[FIREBASE SW]", ...a);}catch{} };
  const err  = (...a)=>{ try{ console.error("[FIREBASE SW]", ...a);}catch{} };

  const META = {
    appEnv: "${esc(appEnv)}",
    target: "${esc(target)}",
    swVersion: "${esc(swVersion)}",
    generatedAt: "${esc(generatedAt)}"
  };

  const ANALYTICS = {
    impressionUrl: "${esc(analytics.impressionUrl)}",
    openUrl: "${esc(analytics.openUrl)}",
    srcParam: "${esc(analytics.srcParam)}",
    cidParam: "${esc(analytics.cidParam)}",
    srcValue: "${esc(analytics.srcValue)}"
  };

  const firebaseConfig = ${JSON.stringify(firebase, null, 2)};
  firebase.initializeApp(firebaseConfig);
  const messaging = firebase.messaging();

  // Example background handler (customize):
  messaging.onBackgroundMessage((payload) => {
    log("onBackgroundMessage", payload);

    const title = payload.notification?.title || "Notification";
    const options = {
      body: payload.notification?.body || "",
      icon: payload.notification?.icon || "/icons/icon-192x192.png",
      data: payload.data || {},
    };

    self.registration.showNotification(title, options);
  });

  self.addEventListener("notificationclick", (event) => {
    event.notification.close();
    const url = (event.notification?.data && event.notification.data.url) || "/";
    event.waitUntil(clients.openWindow(url));
  });
})();
`;
}

// ----------------- plugin -----------------

export function generateFirebaseMessagingSw(options: FcmSwOptions): Plugin {
  const filename = options.filename ?? DEFAULTS.filename;
  const compatVersion = options.firebaseCompatVersion ?? DEFAULTS.firebaseCompatVersion;
  const analytics: ResolvedAnalytics = {
    impressionUrl: options.analytics?.impressionUrl ?? '',
    openUrl: options.analytics?.openUrl ?? '',
    srcParam: options.analytics?.srcParam ?? 'src',
    cidParam: options.analytics?.cidParam ?? 'cid',
    srcValue: options.analytics?.srcValue ?? 'fcm',
  };

  let logger!: Logger;
  let config!: ResolvedConfig;
  let base = '/';
  let root = process.cwd();
  let mode: 'development' | 'production' = 'production';
  let command: 'serve' | 'build' = 'build';

  /** Cached SW source — built once per process; invalidated only by a restart. */
  let lastCode: string | null = null;

  const resolveFirebaseConfig = (): FirebaseConfig => {
    const provided =
      typeof options.firebase === 'function'
        ? options.firebase({ mode, command, config })
        : options.firebase;

    const envFallback: FirebaseEnvCfg = {
      apiKey: process.env.FIREBASE_API_KEY,
      authDomain: process.env.FIREBASE_AUTH_DOMAIN,
      projectId: process.env.FIREBASE_PROJECT_ID,
      storageBucket: process.env.FIREBASE_STORAGE_BUCKET,
      messagingSenderId: process.env.FIREBASE_MESSAGING_SENDER_ID,
      appId: process.env.FIREBASE_APP_ID,
      measurementId: process.env.FIREBASE_MEASUREMENT_ID,
    };

    // Explicitly-provided config overrides env fallback.
    const merged: FirebaseEnvCfg = { ...envFallback, ...provided };
    validateFirebaseConfig(merged);

    return {
      apiKey: merged.apiKey,
      authDomain: merged.authDomain,
      projectId: merged.projectId,
      storageBucket: merged.storageBucket,
      messagingSenderId: merged.messagingSenderId,
      appId: merged.appId,
      ...(merged.measurementId ? { measurementId: merged.measurementId } : {}),
    };
  };

  const build = (): string => {
    const appEnv = options.meta?.appEnv ?? mode;
    const target = options.meta?.target ?? 'web';
    const firebase = resolveFirebaseConfig();
    const generatedAt = nowISO();
    const swVersion = sha256(`${appEnv}:${target}:${generatedAt}`).slice(0, 12);

    let code = buildSwTemplate({ appEnv, target, swVersion, generatedAt, firebase, analytics, compatVersion });
    if (options.minify ?? mode === 'production') code = minifyTemplate(code);
    if (options.transform) code = options.transform(code);

    lastCode = code;
    return code;
  };

  const ensureBuilt = (): string => lastCode ?? build();

  return {
    name: PLUGIN_NAME,

    configResolved(resolved) {
      config = resolved;
      logger = resolved.logger;
      base = resolved.base || '/';
      root = resolved.root || process.cwd();
      command = resolved.command;
      mode = command === 'serve' ? 'development' : 'production';
    },

    async buildStart() {
      try {
        const code = build();
        if (options.outputDir) {
          const outPath = path.resolve(root, options.outputDir, filename);
          await writeFileIfChanged(outPath, code, logger, TAG);
        }
      } catch (e) {
        logger.error(`${TAG} build failed: ${e instanceof Error ? e.message : String(e)}`);
        throw e;
      }
    },

    generateBundle() {
      this.emitFile({ type: 'asset', fileName: filename, source: ensureBuilt() });
      logger.info(`${TAG} emitted ${filename}`);
    },

    configureServer(server: ViteDevServer) {
      const route = publicRoute(base, filename);
      server.middlewares.use(route, (req, res) => {
        try {
          sendAsset(req, res, {
            content: ensureBuilt(),
            contentType: 'application/javascript; charset=utf-8',
          });
        } catch (e) {
          res.statusCode = 500;
          res.end(`/* ${e instanceof Error ? e.message : String(e)} */`);
        }
      });
      logger.info(`${TAG} dev route mounted → ${route} (no-store)`);
    },
  };
}

export default generateFirebaseMessagingSw;
