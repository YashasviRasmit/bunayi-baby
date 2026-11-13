// Bundles + minifies the site's JavaScript and CSS into /public/dist with content-hashed
// file names (so browsers can cache them forever and still get updates instantly).
// The admin page (public/admin/) gets its own separate bundle, so none of its code is ever
// downloaded by shoppers.
import fs from 'node:fs';
import path from 'node:path';

const BUNDLE_RE = /^(app|styles|admin|admin-styles)-[A-Z0-9]+\.(js|css)$/i;

export async function buildAssets({ publicDir, log = console }) {
  let esbuild;
  try { esbuild = await import('esbuild'); } catch {
    log.warn('[build] minifier is not installed - serving unminified files (run "npm install" once to fix)');
    return null;
  }
  const outdir = path.join(publicDir, 'dist');
  const adminJsIn = path.join(publicDir, 'admin', 'admin.js');
  const adminCssIn = path.join(publicDir, 'admin', 'admin.css');
  const hasAdmin = fs.existsSync(adminJsIn) && fs.existsSync(adminCssIn);
  try {
    const result = await esbuild.build({
      entryPoints: {
        app: path.join(publicDir, 'js', 'app.js'),
        styles: path.join(publicDir, 'css', 'styles.css'),
        ...(hasAdmin ? { admin: adminJsIn, 'admin-styles': adminCssIn } : {}),
      },
      bundle: true,
      minify: true,
      format: 'esm',
      target: 'es2020',
      outdir,
      entryNames: '[name]-[hash]',
      external: ['/fonts/*', '/images/*'],
      legalComments: 'none',
      metafile: true,
      logLevel: 'silent',
    });
    const outputs = Object.keys(result.metafile.outputs).map((f) => path.basename(f));
    const js = outputs.find((f) => /^app-[A-Z0-9]+\.js$/i.test(f));
    const css = outputs.find((f) => /^styles-[A-Z0-9]+\.css$/i.test(f));
    if (!js || !css) throw new Error('unexpected build output');
    const adminJs = outputs.find((f) => /^admin-[A-Z0-9]+\.js$/i.test(f));
    const adminCss = outputs.find((f) => /^admin-styles-[A-Z0-9]+\.css$/i.test(f));
    // Tidy up bundles from earlier builds.
    const keep = new Set([js, css, adminJs, adminCss].filter(Boolean));
    for (const f of fs.readdirSync(outdir)) {
      if (BUNDLE_RE.test(f) && !keep.has(f)) fs.rmSync(path.join(outdir, f), { force: true });
    }
    return {
      js: `/dist/${js}`,
      css: `/dist/${css}`,
      ...(adminJs && adminCss ? { adminJs: `/dist/${adminJs}`, adminCss: `/dist/${adminCss}` } : {}),
    };
  } catch (err) {
    log.error(`[build] failed, serving unminified files instead: ${err.message}`);
    return null;
  }
}
