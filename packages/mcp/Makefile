.PHONY: npm mcpb clean

NAME := tinify-mcp
SRC := src/index.ts
DIST := dist

# On Windows, Git Bash rewrites arguments that look like POSIX paths before running a
# Windows program: the bundle's shebang `#!/usr/bin/env node` would become
# `#!C:/Program Files/Git/usr/bin/env node`, which npm's .cmd shim can't run. Turn that off.
export MSYS_NO_PATHCONV := 1
export MSYS2_ARG_CONV_EXCL := *

# The npm package: src/ and ../core built into one JavaScript file for Node, and its
# tarball. The dependencies in package.json stay external: npm installs them. Not
# --packages=external, which would leave @tinify/core out too, and it isn't on npm.
# The banner is the shebang that lets npm run it as the `tinify-mcp` command.
# npm packs the LICENSE only from this folder, so it's copied from the repo's. The README is
# committed here.
DEPENDENCIES = $(shell bun -p 'Object.keys(require("./package.json").dependencies).join(" ")')

npm:
	bun build --target=node $(addprefix --external=,$(DEPENDENCIES)) --banner="#!/usr/bin/env node" $(SRC) --outfile $(DIST)/$(NAME).mjs
	cp ../../LICENSE .
	mkdir -p $(DIST)/npm
	npm pack --pack-destination $(DIST)/npm

# The Claude desktop extension: src/ built into one JavaScript file with every dependency
# inside (no externals: the extension is installed with nothing around it; tinify reads no
# files at runtime, so one file is safe), the manifest and icon beside it, all packed into
# dist/tinify-mcp-<version>.mcpb. mcpb comes from the dev dependency, run with node by its
# path: never `bunx`/`npx`, which download a package they can't find, and not
# node_modules/.bin/mcpb, a shell script that Windows can't run without a shim.
# icon.png is TinyPNG's 256 × 256 panda, the WordPress plugin's icon, which the ChatGPT
# plugin uses too.
VERSION = $(shell bun -p 'require("./package.json").version')
MCPB_CLI := node_modules/@anthropic-ai/mcpb/dist/cli/cli.js

mcpb:
	rm -rf $(DIST)/mcpb
	bun build --target=node $(SRC) --outfile $(DIST)/mcpb/server/index.mjs
	cp manifest.json icon.png $(DIST)/mcpb/
	node $(MCPB_CLI) pack $(DIST)/mcpb $(DIST)/$(NAME)-$(VERSION).mcpb

clean:
	rm -rf $(DIST) LICENSE
