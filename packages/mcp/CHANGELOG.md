# Changelog

## 1.0.0 (2026-12-17)


### Features

* **mcp:** add @tinify/mcp, an MCP server that compresses images with Tinify ([04dd1ac](https://github.com/tinify/tinify-tools/commit/04dd1ac0584e8ceb4b3c162a236cd867ccfb4d88))


### Bug Fixes

* --concurrency is at most 60 ([981e4c8](https://github.com/tinify/tinify-tools/commit/981e4c8fe52c2585ffc35dafb94c582906ffce87))
* a full disk or a rejected key also stops the images still in their checks ([33e4421](https://github.com/tinify/tinify-tools/commit/33e4421ffa3461286762339e98263b3cfb7ccdaf))
* a named pipe in a folder no longer hangs the run ([107106d](https://github.com/tinify/tinify-tools/commit/107106daaacbd7910c1c12c0af5bd6decb0f7a7a))
* a reply from Tinify that isn't an image is never written ([8dfb90e](https://github.com/tinify/tinify-tools/commit/8dfb90e8cdc71c048d2532b18c8916bccf8ae677))
