.PHONY: build clean release npm test typecheck lint check

# The CLI's builds: packages/cli/Makefile, with its output in packages/cli/dist.
build clean release npm:
	$(MAKE) -C packages/cli $@

test:
	bun test

typecheck:
	bun run typecheck

lint:
	bun run lint
	bun run format:check

check: typecheck lint test
