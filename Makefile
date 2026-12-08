.PHONY: test run smoke eval

test:
	podman-compose -f compose.test.yaml up --build --force-recreate --abort-on-container-exit --exit-code-from checks

run:
	podman-compose up --build -d --wait --wait-timeout 60

smoke:
	podman-compose exec -T companion npm run smoke:live

eval:
	podman-compose run --build --rm --no-deps -T companion npm run eval:models
