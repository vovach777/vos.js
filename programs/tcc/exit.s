# void until_exit(void (*f)(int, char **), int argc, char **argv): calls f; leave() inside it comes back here
	.tabletype	__indirect_function_table, funcref
	.functype	until_exit (i64, i32, i64) -> ()
	.functype	leave () -> ()
	.tagtype	vos_exit

	.section	.text.until_exit,"",@
	.globl	until_exit
	.type	until_exit,@function
until_exit:
	.functype	until_exit (i64, i32, i64) -> ()
	try
	local.get	1
	local.get	2
	local.get	0
	i32.wrap_i64
	call_indirect	(i32, i64) -> ()
	catch	vos_exit
	end_try
	end_function

	.section	.text.leave,"",@
	.globl	leave
	.type	leave,@function
leave:
	.functype	leave () -> ()
	throw	vos_exit
	end_function

	.section	.tag.vos_exit,"",@
	.globl	vos_exit
vos_exit:
