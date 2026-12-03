.PHONY: build clean release npm

NAME := tinify
SRC := src/index.ts
DIST := dist

# On Windows, Git Bash rewrites arguments that look like POSIX paths before running a
# Windows program: the npm bundle's shebang `#!/usr/bin/env node` would become
# `#!C:/Program Files/Git/usr/bin/env node`, which npm's .cmd shim can't run. Turn that off.
export MSYS_NO_PATHCONV := 1
export MSYS2_ARG_CONV_EXCL := *

build:
	bun build --compile $(SRC) --outfile $(DIST)/$(NAME)

# macOS binaries must be signed to run on Apple Silicon, and codesign only
# exists on macOS, so releases are built there. --force: Bun leaves the x64 binary
# with Bun's own Developer ID signature, now broken, and codesign only replaces
# an existing signature with --force.
release: clean
	@command -v codesign >/dev/null || { echo "release: codesign not found; run this on macOS" >&2; exit 1; }
	mkdir -p $(DIST)
	bun build --compile --target=bun-darwin-arm64 $(SRC) --outfile $(DIST)/$(NAME)-darwin-arm64
	bun build --compile --target=bun-darwin-x64  $(SRC) --outfile $(DIST)/$(NAME)-darwin-x64
	bun build --compile --target=bun-linux-arm64 $(SRC) --outfile $(DIST)/$(NAME)-linux-arm64
	bun build --compile --target=bun-linux-x64   $(SRC) --outfile $(DIST)/$(NAME)-linux-x64
	bun build --compile --target=bun-windows-x64 $(SRC) --outfile $(DIST)/$(NAME)-windows-x64.exe
	codesign --force -s - $(DIST)/$(NAME)-darwin-arm64
	codesign --force -s - $(DIST)/$(NAME)-darwin-x64
	cd $(DIST) && shasum -a 256 $(NAME)-* > SHA256SUMS

# The npm package: src/ and ../core built into one JavaScript file for Node, and its
# tarball. The dependencies in package.json stay external: npm installs them. Not
# --packages=external, which would leave @tinify/core out too, and it isn't on npm. The
# binaries above bundle everything; --compile always does.
# The banner is the shebang that lets npm run it as the `tinify` command.
# npm packs the README and LICENSE only from this folder, so they're copied from the repo's.
DEPENDENCIES = $(shell bun -p 'Object.keys(require("./package.json").dependencies).join(" ")')

npm:
	bun build --target=node $(addprefix --external=,$(DEPENDENCIES)) --banner="#!/usr/bin/env node" $(SRC) --outfile $(DIST)/$(NAME).mjs
	cp ../../README.md ../../LICENSE .
	mkdir -p $(DIST)/npm
	npm pack --pack-destination $(DIST)/npm

clean:
	rm -rf $(DIST) README.md LICENSE
