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

@test "mesheryctl design clone creates a copy with the given name" {
  [ -n "$DESIGN_ID" ]
  CLONE_NAME="e2e-clone-$RANDOM"
  run $MESHERYCTL_BIN design clone "$DESIGN_ID" --name "$CLONE_NAME"
  assert_success
  assert_output --partial "cloned as"
  assert_output --partial "$CLONE_NAME"

  CLONE_ID=$(echo "$output" | grep -oE '[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}' | tail -n 1)
  [ -n "$CLONE_ID" ]
  run $MESHERYCTL_BIN design delete "$CLONE_ID"
  assert_success
}

@test "mesheryctl design clone with blank name throws an error" {
  run $MESHERYCTL_BIN design clone "$DESIGN_ID" --name " "
  assert_failure
  assert_output --partial "--name cannot be empty"
}

@test "mesheryctl design clone with no argument throws an error" {
  run $MESHERYCTL_BIN design clone
  assert_failure
  assert_output --partial "design name or ID not provided"
}
