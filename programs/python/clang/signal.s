# void vos_signal(i64): the core calls it for a handler, also while the process sleeps.  Then the live part of the stack
# ends at nap_sp and not where the global points.
	.globaltype	__stack_pointer, i64
	.functype	vos_handle (i64) -> ()
	.section	.text.vos_signal,"",@
	.globl	vos_signal
	.type	vos_signal,@function
vos_signal:
	.functype	vos_signal (i64) -> ()
	.local		i64
	global.get	__stack_pointer
	local.set	1
	i64.const	nap_state
	i32.load	0
	i32.const	1
	i32.eq
	if
	i64.const	nap_sp
	i64.load	0
	global.set	__stack_pointer
	end_if
	local.get	0
	call	vos_handle
	local.get	1
	global.set	__stack_pointer
	end_function
