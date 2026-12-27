.DEFAULT_GOAL := help

PNPM ?= pnpm

.PHONY: help update install build check test status companion companion-install companion-remove companion-smoke

help:
	@printf '%s\n' \
		'make update   Update Vencord, validate, build, and deploy with plugin' \
		'make install  Validate, build, and deploy current checkout with plugin' \
		'make build    Validate and build without deploying' \
		'make check    Run tests, lint, and typecheck' \
		'make test     Run mock tests' \
		'make status   Show source, deployment, and backup information' \
		'make companion  Build the independent Linux loader without installing' \
		'make companion-smoke STOCK_DIST=/path/to/dist  Test stock Vencord offline' \
		'make companion-install  Install or refresh managed loader (stock Vencord only)' \
		'make companion-remove   Restore the original managed loader' \
		'Quit Discord before make update or make install; reopen afterward.'

update:
	$(PNPM) run manage link --confirm
	$(PNPM) run update:upstream
	$(PNPM) run manage deploy --confirm

install:
	$(PNPM) run manage link --confirm
	$(PNPM) run build
	$(PNPM) run manage deploy --confirm

companion:
	node companion/build.mjs

companion-smoke:
	node companion/smoke.mjs "$(STOCK_DIST)"

companion-install companion-remove:
	node tools/manage.mjs $@ --confirm

build:
	$(PNPM) run build

check:
	$(PNPM) run check

test:
	$(PNPM) test

status:
	$(PNPM) run status
