(module
 (import "env" "buffer" (memory 1 1 shared))
 (func $start (param $x i64) (result i64)
  (i64.add (i64.add (local.get $x) (i64.load (i32.const 0))) (i64.const 7)))
 (export "start" (func $start)))
