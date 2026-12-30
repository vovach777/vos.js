# void nap(void): the process sleeps here.  First it leaves all the functions up to start(); when the core enters
# start() again, they come back to this call with state 2, and the program goes on.
	.globaltype	__stack_pointer, i64
	.functype	start_unwind (i32) -> ()
	.import_module	start_unwind, asyncify
	.import_name	start_unwind, start_unwind
	.functype	stop_rewind () -> ()
	.import_module	stop_rewind, asyncify
	.import_name	stop_rewind, stop_rewind
	.functype	nap () -> ()
	.section	.text.nap,"",@
	.globl	nap
	.type	nap,@function
nap:
	.functype	nap () -> ()
	i64.const	nap_state
	i32.load	0
	i32.const	2
	i32.eq
	if
	i64.const	nap_sp
	i64.load	0
	global.set	__stack_pointer
	i64.const	nap_state
	i32.const	0
	i32.store	0
	call	stop_rewind
	else
	i64.const	nap_sp
	global.get	__stack_pointer
	i64.store	0
	i64.const	nap_state
	i32.const	1
	i32.store	0
	i64.const	nap_data
	i32.wrap_i64
	call	start_unwind
	end_if
	end_function
