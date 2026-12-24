import { readFile, writeFile, readdir } from "fs/promises";
import { extname } from "path";
import { createHash } from "crypto";

import { rollup } from "rollup";
import url from "@rollup/plugin-url";
import { transform as esbuildTransform } from "esbuild";
import commonjs from "@rollup/plugin-commonjs";
import nodeResolve from "@rollup/plugin-node-resolve";
import swc from "@swc/core";

const extensions = [".js", ".jsx", ".mjs", ".ts", ".tsx", ".cts", ".mts"];
const esbuildLoaders = { ".js": "js", ".jsx": "jsx", ".ts": "ts", ".tsx": "tsx" };
const tsconfigRaw = JSON.parse(await readFile(new URL("./tsconfig.json", import.meta.url), "utf8"));

/** @type {import("rollup").InputPluginOption} */
const plugins = [
    nodeResolve({ extensions: [".mjs", ".js", ".json", ".node", ".jsx", ".ts", ".tsx"] }),
    commonjs(),
    url({
        include: ["**/*.svg", "**/*.png", "**/*.jpg", "**/*.gif"],
        limit: 0,
    }),
    {
        name: "swc",
        async transform(code, id) {
            const ext = extname(id);
            if (!extensions.includes(ext)) return null;

            const ts = ext.includes("ts");
            const tsx = ts ? ext.endsWith("x") : undefined;
            const jsx = !ts ? ext.endsWith("x") : undefined;

            const result = await swc.transform(code, {
                filename: id,
                jsc: {
                    externalHelpers: true,
                    parser: {
                        syntax: ts ? "typescript" : "ecmascript",
                        tsx,
                        jsx,
                    },
                },
                env: {
                    targets: "defaults",
                    include: [
                        "transform-classes",
                        "transform-arrow-functions",
                    ],
                },
            });
            return result.code;
        },
    },
    // Use esbuild directly so the build does not depend on a Rollup-major-specific wrapper.
    {
        name: "esbuild",
        async transform(code, id) {
            const loader = esbuildLoaders[extname(id)];
            if (!loader || /[\\/]node_modules[\\/]/.test(id)) return null;

            const result = await esbuildTransform(code, {
                loader,
                target: "es2020",
                minify: true,
                sourcemap: true,
                sourcefile: id,
                tsconfigRaw,
            });
            for (const warning of result.warnings) this.warn(warning.text);
            return { code: result.code, map: result.map };
        },
        async renderChunk(code, chunk) {
            const result = await esbuildTransform(code, {
                loader: "js",
                minify: true,
                sourcemap: true,
                sourcefile: chunk.fileName,
            });
            for (const warning of result.warnings) this.warn(warning.text);
            return { code: result.code, map: result.map };
        },
    },
];

for (const plugin of await readdir("./plugins")) {
    const manifest = JSON.parse(await readFile(`./plugins/${plugin}/manifest.json`));
    const outPath = `./dist/${plugin}/index.js`;

    try {
        const bundle = await rollup({
            input: `./plugins/${plugin}/${manifest.main}`,
            onwarn: () => {},
            plugins,
        });

        await bundle.write({
            file: outPath,
            globals(id) {
                if (id.startsWith("@vendetta")) return id.substring(1).replace(/\//g, ".");
                const map = {
                    react: "window.React",
                };

                return map[id] || null;
            },
            format: "iife",
            compact: true,
            exports: "named",
        });
        await bundle.close();

        const toHash = await readFile(outPath);
        manifest.hash = createHash("sha256").update(toHash).digest("hex");
        manifest.main = "index.js";
        await writeFile(`./dist/${plugin}/manifest.json`, JSON.stringify(manifest));

        console.log(`Successfully built ${manifest.name}!`);
    } catch (error) {
        console.error("Failed to build plugin...", error);
        process.exit(1);
    }
}