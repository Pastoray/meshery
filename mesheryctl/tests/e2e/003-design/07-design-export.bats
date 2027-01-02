#!/usr/bin/env bats

setup_file() {
  "$MESHERYCTL_BIN" design import -f "$BATS_TEST_DIRNAME/fixtures/design-import/nginx.yaml" --source-type "Kubernetes Manifest" \
    | sed -n 's/.*Design ID: \([0-9a-f]\{8\}\).*/\1/p' > "$BATS_FILE_TMPDIR/id"
}

teardown_file() {
  "$MESHERYCTL_BIN" design delete "$(cat "$BATS_FILE_TMPDIR/id")" || true
}

setup() {
  load "$E2E_HELPERS_PATH/bats_libraries"
  _load_bats_libraries
  DESIGN_ID=$(cat "$BATS_FILE_TMPDIR/id")
}

@test "mesheryctl design export writes the design to the output directory" {
  [ -n "$DESIGN_ID" ]
  run $MESHERYCTL_BIN design export "$DESIGN_ID" --output "$BATS_TEST_TMPDIR"
  assert_success
  assert_output --partial "Design exported to"
  EXPORTED=$(find "$BATS_TEST_TMPDIR" -name '*.yaml' | head -n 1)
  [ -s "$EXPORTED" ]
  run cat "$EXPORTED"
  assert_output --partial "nginx-deployment"
}

@test "mesheryctl design export with invalid type throws an error" {
  run $MESHERYCTL_BIN design export "$DESIGN_ID" --type invalid
  assert_failure
  assert_output --partial "invalid --type"
}

@test "mesheryctl design export with nonexistent design throws an error" {
  run $MESHERYCTL_BIN design export "nonexistent-design" --output "$BATS_TEST_TMPDIR"
  assert_failure
  assert_output --partial "nonexistent-design"
}
