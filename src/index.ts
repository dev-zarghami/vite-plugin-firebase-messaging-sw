// vite/plugins/generate-firebase-messaging-sw.ts
import path from "node:path";
import type {Plugin, ResolvedConfig, ViteDevServer} from "vite";
import {
    createLogger,
    formatBytes,
    resolveOutputPath,
    sha256,
    writeFileIfChanged,
    NOW_ISO,
} from "./helper";

// ----------------- types -----------------

type FirebaseEnvCfg = Record<string, string | undefined>;

export type FirebaseConfig = {
    apiKey: string;
    authDomain: string;
    projectId: string;
    storageBucket: string;
    messagingSenderId: string;
    appId: string;
    measurementId?: string;
};

export type FcmSwOptions = {
    outputDir?: string; // where to mirror file (default: "static")
    filename?: string; // default: "firebase-messaging-sw.js"
    firebaseCompatVersion?: string; // default: "9.22.2"
    firebase:
        | FirebaseConfig
        | ((
        ctx: {
            mode: "development" | "production";
            command: "serve" | "build";
            config: ResolvedConfig;
        },
    ) => FirebaseConfig);
    meta?: {
        appEnv?: string;
        target?: string;
    };
    analytics?: {
        impressionUrl?: string;
        openUrl?: string;
        srcParam?: string;
        cidParam?: string;
        srcValue?: string;
    };
    minify?: boolean;
    transform?: (code: string) => string;
};

const DEFAULTS: Required<
    Pick<FcmSwOptions, "outputDir" | "filename" | "firebaseCompatVersion">
> = {
    outputDir: "static",
    filename: "firebase-messaging-sw.js",
    firebaseCompatVersion: "9.22.2",
};

// ----------------- helpers -----------------

function validateFirebaseConfig(cfg: FirebaseEnvCfg): asserts cfg is Record<string, string> {
    const required = [
        "apiKey",
        "authDomain",
        "projectId",
        "storageBucket",
        "messagingSenderId",
        "appId",
    ] as const;
    const missing = required.filter((k) => !cfg[k]);
    if (missing.length) {
        throw new Error(`Missing Firebase configs: ${missing.join(", ")}`);
    }
}

const esc = (s: string) => s.replace(/\\/g, "\\\\").replace(/`/g, "\\`");

function jsMinifySimple(code: string) {
    return (
        code
            .replace(/\/\*[\s\S]*?\*\//g, "")
            .replace(/[ \t]+/g, " ")
            .replace(/\n\s+/g, "\n")
            .trim() + "\n"
    );
}

// ----------------- template builder -----------------

function buildSwTemplate(meta: {
    appEnv: string;
    target: string;
    swVersion: string;
    generatedAt: string;
    firebase: FirebaseConfig;
    analytics: Required<NonNullable<FcmSwOptions["analytics"]>>;
    compatVersion: string;
}) {
    const {appEnv, target, swVersion, generatedAt, firebase, analytics, compatVersion} =
        meta;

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

  // ... trimmed for brevity (your full SW logic goes here) ...
})();
`;
}

// ----------------- plugin -----------------

export function generateFirebaseMessagingSw(options: FcmSwOptions): Plugin {
    const log = createLogger("fcm-sw");

    const outputDir = options.outputDir ?? DEFAULTS.outputDir;
    const filename = options.filename ?? DEFAULTS.filename;
    const compatVersion = options.firebaseCompatVersion ?? DEFAULTS.firebaseCompatVersion;

    const analytics = {
        impressionUrl: options.analytics?.impressionUrl ?? "",
        openUrl: options.analytics?.openUrl ?? "",
        srcParam: options.analytics?.srcParam ?? "src",
        cidParam: options.analytics?.cidParam ?? "cid",
        srcValue: options.analytics?.srcValue ?? "fcm",
    };

    let resolvedConfig: ResolvedConfig;
    let mode: "development" | "production" = "production";
    let command: "serve" | "build" = "build";
    let root = process.cwd();
    let lastCode = "";
    let lastEtag = "";

    const resolveFirebaseConfig = (): FirebaseConfig => {
        const provided =
            typeof options.firebase === "function"
                ? options.firebase({mode, command, config: resolvedConfig})
                : options.firebase;

        const envFallback = {
            apiKey: process.env.FIREBASE_API_KEY,
            authDomain: process.env.FIREBASE_AUTH_DOMAIN,
            projectId: process.env.FIREBASE_PROJECT_ID,
            storageBucket: process.env.FIREBASE_STORAGE_BUCKET,
            messagingSenderId: process.env.FIREBASE_MESSAGING_SENDER_ID,
            appId: process.env.FIREBASE_APP_ID,
            measurementId: process.env.FIREBASE_MEASUREMENT_ID,
        };

        const merged: FirebaseEnvCfg = {...envFallback, ...provided};
        validateFirebaseConfig(merged);

        return {
            apiKey: merged.apiKey!,
            authDomain: merged.authDomain!,
            projectId: merged.projectId!,
            storageBucket: merged.storageBucket!,
            messagingSenderId: merged.messagingSenderId!,
            appId: merged.appId!,
            ...(merged.measurementId ? {measurementId: merged.measurementId} : {}),
        };
    };

    const buildOnce = () => {
        const appEnv = options.meta?.appEnv ?? mode;
        const target = options.meta?.target ?? "web";
        const firebase = resolveFirebaseConfig();

        const generatedAt = NOW_ISO();
        const swVersion = sha256(`${appEnv}:${target}:${generatedAt}`).slice(0, 12);

        let code = buildSwTemplate({
            appEnv,
            target,
            swVersion,
            generatedAt,
            firebase,
            analytics,
            compatVersion,
        });

        if (options.minify ?? mode === "production") code = jsMinifySimple(code);
        if (options.transform) code = options.transform(code);

        lastCode = code;
        lastEtag = sha256(code).slice(0, 12);
        return {code, etag: lastEtag};
    };

    return {
        name: "vite-plugin-firebase-messaging-sw",
        apply: () => true,

        configResolved(config) {
            resolvedConfig = config;
            mode = (config.mode as "development" | "production") ?? "production";
            command = config.command as "serve" | "build";
            root = config.root ?? process.cwd();
        },

        buildStart() {
            try {
                const {code} = buildOnce();
                // Optionally mirror to disk
                const outPath = resolveOutputPath(path.resolve(root, outputDir), filename);
                writeFileIfChanged(outPath, code)
            } catch (e: any) {
                log.warn("Error generating Firebase SW", {err: e?.message || String(e)});
                throw e;
            }
        },

        generateBundle() {
            const {code} = buildOnce();
            this.emitFile({
                type: "asset",
                fileName: filename,
                source: code,
            });
            log.info("FCM SW emitted", {
                file: filename,
                size: formatBytes(Buffer.byteLength(code)),
                etag: lastEtag,
            });
        },

        configureServer(server: ViteDevServer) {
            const base = (resolvedConfig?.base ?? "/").replace(/\/+$/, "/");
            const route = path.posix.join(base, filename);

            server.middlewares.use(route, (_req, res) => {
                try {
                    const {code, etag} = buildOnce();
                    res.setHeader("Content-Type", "application/javascript; charset=utf-8");
                    res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate, max-age=0");
                    res.setHeader("Pragma", "no-cache");
                    res.setHeader("Expires", "0");
                    res.setHeader("ETag", etag);
                    res.end(code);
                } catch (e: any) {
                    res.statusCode = 500;
                    res.end(`/* ${String(e?.message || e || "SW build error")} */`);
                }
            });

            log.info(`dev route mounted → ${route} (no-store)`);
        },
    };
}

export default generateFirebaseMessagingSw;
