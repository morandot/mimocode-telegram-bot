.PHONY: ci
ci:
	bun run lint
	bun run typecheck
	bun test
	@check_dir=$$(mktemp -d) && trap 'rm -rf "$$check_dir"' EXIT && bun run build --outdir "$$check_dir"
