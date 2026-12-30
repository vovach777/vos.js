/* The optimizer of `wasmmat -O1`: IR -> IR.  Included by wasmmat.c.

   The twin of tools/wasmopt.py of tinycc: the same steps in the same order, so that the wasm is the same byte for byte.
   What each step may do and why is written there.  Here an instruction has no address: a jump holds the index of its
   target (Insn.goal), and each pass that adds or drops instructions gives a map from the old indices to the new.

     1. promote       scalars of the frame whose address is not taken become registers
     2. rewrite       constants and ranges through the whole function; unreachable code goes
     3. copies, dead  the source of a copy is read instead of the copy; unread results go
     4. inline_calls  small functions into their callers, callees first
     5. split_copies  small structs of the frame are split into their fields, which step 1 then takes
     6. share         registers that are never live together become one

   Between the passes the instructions of a function are packed: the heap of a program built by tcc is 64 MB. */

#define INLINE_SIZE 40          /* instructions of a callee */
#define INLINE_GROWTH 600       /* instructions a caller may gain */
#define MAX_WORK 4000000        /* blocks x registers: a larger function is folded block by block */

typedef struct { int off, reg; } Slot;
struct Opt {
    int on, state;                              /* on: may be rewritten; state: 1 being done, 2 done */
    int norig, nregs;                           /* registers of the IR come first, then those made here */
    int frame, extent;                          /* bytes of the frame still used; what was ever used */
    int *param_reg;                             /* parameter -> its register, or NONE */
    Locals locals;
    ARRAY(Slot) slots;                          /* offset -> the register that took its place */
    ARRAY(int) callees;                         /* functions, by address */
    uint8_t *packed;
    int ninsns, small;                          /* small: may be inlined */
};
static Opt *w;                                  /* the one in body */

/* ---- instructions */

static ARRAY(Insn) made;                        /* what a pass writes; then it becomes the body */
static int *moved;                              /* old index -> new index */
#define NEW_GOAL(i) (-2 - (i))                  /* a goal that is an index in `made` already */

static void begin(void) { made.n = 0; moved = ANEW(int, body.n + 1); }
static void finish(void)
{
    __typeof__(body) was = body;
    int i;
    moved[body.n] = made.n;
    for (i = 0; i < made.n; i++) {
        Insn *x = made.v + i;
        if (IS_JUMP(x->op)) x->goal = x->goal < NONE ? -2 - x->goal : moved[x->goal];
    }
    body.v = made.v; body.n = made.n; body.cap = made.cap;
    made.v = was.v; made.cap = was.cap;
}

static int new_reg(void) { return w->nregs++; }
static Arg reg_arg(int r) { Arg a; memset(&a, 0, sizeof a); a.kind = 'r'; a.v = r; a.at = NONE; return a; }
static Arg num_arg(int64_t v) { Arg a = reg_arg(0); a.kind = '#'; a.v = v; return a; }
static Arg float_arg(uint64_t bits) { Arg a = reg_arg(0); a.kind = 'f'; a.v = bits; return a; }
static Arg slot_arg(int off, int mem) { Arg a = reg_arg(0); a.kind = 'L'; a.v = (int64_t)off; a.mem = mem; return a; }
static int is_num(const Arg *a, int64_t v) { return a->kind == '#' && !a->big && (int64_t)a->v == v; }

/* x becomes another instruction with the line and the text of the old one */
static void remake(Insn *x, int o, int ty, int ty2, int width, Arg a, Arg b)
{
    x->op = o; x->ty = ty; x->ty2 = ty2; x->width = width; x->nargs = 2; x->vol = 0;
    x->a[0] = a; x->a[1] = b;
    memset(x->a + 2, 0, sizeof x->a[2]);
}
/* r = b as a value of type ty comes out of a slot of that type */
static void remake_typed(Insn *x, int ty, Arg a, Arg b)
{
    if (ty == T_F64 || ty == T_I64 || ty == T_U64) remake(x, O_MOV, ty, 0, 0, a, b);
    else if (ty == T_F32) remake(x, O_CVT, T_F64, T_F32, 0, a, b);
    else remake(x, O_CVT, T_I64, ty, 0, a, b);
}

static int def_of(const Insn *x)                /* the register that x writes, or NONE */
{
    switch (x->op) {
    case O_ST: case O_RET: case O_COPY: case O_ARG: case O_CLAIM: case O_JMP: case O_BNZ: case O_BZ: return NONE;
    case O_CALL: if (VOIDISH(x->ty)) return NONE;
    }
    return IS_MARKER(x->op) || !x->nargs || x->a[0].kind != 'r' ? NONE : (int)x->a[0].v;
}
static int uses_of(const Insn *x, int *k)       /* the operands of x that are registers it reads */
{
    int i, end, n = 0;
    switch (x->op) {
    case O_JMP: case O_CLAIM: case O_ADDR: case O_VASTART: return 0;
    case O_ST: case O_COPY: i = 0; end = 2; break;
    case O_RET: case O_BZ: case O_BNZ: i = 0; end = x->nargs ? 1 : 0; break;
    case O_LD: case O_MOV: case O_NEG: case O_CVT: case O_CVTSAT: case O_ARG: case O_CALL: i = 1; end = 2; break;
    default: i = 1; end = IS_MARKER(x->op) ? 0 : 3;
    }
    for (; i < end; i++) if (x->a[i].kind == 'r') k[n++] = i;
    return n;
}
static int type_size(int ty) { return ty == T_F32 ? 4 : ty == T_F64 ? 8 : BITS(ty) / 8; }
static int is_compare(int o) { return o >= O_EQ && o <= O_UGE; }
static int is_divide(int o) { return o >= O_DIV && o <= O_UMOD; }
static int is_wrap(int o) { return o == O_ADD || o == O_SUB || o == O_MUL || (o >= O_AND && o <= O_SHL); }

static int removable(const Insn *x)             /* no effect except its result */
{
    int o = x->op;
    if (o == O_LD) return !x->vol;
    if (o == O_MOV || o == O_ADDR || o == O_NEG || o == O_VASTART || is_wrap(o) || o == O_SAR || o == O_SHR || is_compare(o)
        || o == O_CVTSAT) return 1;
    if (is_divide(o)) return (o == O_DIV && IS_FLOAT(x->ty))
        || (x->a[2].kind == '#' && !IS_FLOAT(x->ty) && norm_const(x->a[2].v, INT_TYPE(x->width, 1)) != 0);
    return o == O_CVT && (!IS_FLOAT(x->ty) || IS_FLOAT(x->ty2));
}
static int float_operand(const Insn *x)         /* the value operands of x are read as floats */
{
    return IS_FLOAT(x->ty) && x->op != O_LD && x->op != O_BZ && x->op != O_BNZ && x->op != O_CALL;
}
static int float_result(const Insn *x)
{
    if (is_compare(x->op)) return 0;
    return IS_FLOAT(x->op == O_CVT || x->op == O_CVTSAT ? x->ty2 : x->ty);
}

/* ---- packing */

static uint8_t *pack_at;
static void put_num(uint64_t v) { while (v > 0x7F) { *pack_at++ = v | 0x80; v >>= 7; } *pack_at++ = v; }
static uint64_t get_num(const uint8_t **p)
{
    uint64_t v = 0;
    int s = 0, b;
    do { b = *(*p)++; v |= (uint64_t)(b & 0x7F) << s; s += 7; } while (b & 0x80);
    return v;
}
static void put_signed(int64_t v) { put_num((uint64_t)v << 1 ^ (v < 0 ? ~(uint64_t)0 : 0)); }
static int64_t get_signed(const uint8_t **p) { uint64_t v = get_num(p); return v >> 1 ^ (v & 1 ? ~(uint64_t)0 : 0); }

static int callee_ok(const Func *f)
{
    int i;
    if (body.n > INLINE_SIZE || f->vararg) return 0;
    for (i = 0; i < body.n; i++) {
        int o = body.v[i].op;
        if (o == O_VASTART || o == O_CLAIM || o == O_SWITCH || o == O_SWDISP) return 0;
    }
    return 1;
}
static void pack(const Func *f)                 /* body -> w; the registers are numbered again, without gaps */
{
    Mark was = mark();
    int *name = ANEW(int, w->nregs), i, k, n = 0, norig = 0;
    uint8_t *start;
    for (i = 0; i < body.n; i++) for (k = 0; k < body.v[i].nargs; k++) if (body.v[i].a[k].kind == 'r') name[body.v[i].a[k].v] = 1;
    for (k = 0; k < f->nparams; k++) if (w->param_reg[k] >= 0) name[w->param_reg[k]] = 1;
    for (i = 0; i < w->nregs; i++) { if (i == w->norig) norig = n; if (name[i]) name[i] = ++n; }
    if (w->norig == w->nregs) norig = n;
    for (i = k = 0; i < w->slots.n; i++) {      /* a register that nobody uses any more is forgotten */
        Slot x = w->slots.v[i];
        if (name[x.reg]) { x.reg = name[x.reg] - 1; w->slots.v[k++] = x; }
    }
    w->slots.n = k;
    for (k = 0; k < f->nparams; k++) if (w->param_reg[k] >= 0) w->param_reg[k] = name[w->param_reg[k]] - 1;
    w->norig = norig; w->nregs = n;
    start = pack_at = anew(body.n, 128);
    for (i = 0; i < body.n; i++) {
        const Insn *x = body.v + i;
        *pack_at++ = x->op; *pack_at++ = x->ty; *pack_at++ = x->ty2; *pack_at++ = x->nargs | x->vol << 2; *pack_at++ = x->al;
        put_num(x->width); put_num(x->line); put_num(x->at); put_num(x->n); put_num(x->addr); put_num(x->goal + 1);
        for (k = 0; k < x->nargs; k++) {
            const Arg *a = x->a + k;
            *pack_at++ = a->kind; *pack_at++ = a->mem | a->big << 1;
            put_signed(a->kind == 'r' ? name[a->v] - 1 : (int64_t)a->v);
            put_num(a->at + 1); put_num(a->n);
        }
    }
    free(w->packed);
    w->packed = xmalloc(pack_at - start);
    memcpy(w->packed, start, pack_at - start);
    w->ninsns = body.n;
    w->small = callee_ok(f);
    release(was);
}
static void unpack(const Opt *from, Insn *x)
{
    const uint8_t *p = from->packed;
    int i, k;
    for (i = 0; i < from->ninsns; i++, x++) {
        memset(x, 0, sizeof *x);
        x->op = *p++; x->ty = *p++; x->ty2 = *p++; x->nargs = *p & 3; x->vol = *p++ >> 2; x->al = *p++;
        x->width = get_num(&p); x->line = get_num(&p); x->at = get_num(&p); x->n = get_num(&p); x->addr = get_num(&p);
        x->goal = (int)get_num(&p) - 1;
        for (k = 0; k < x->nargs; k++) {
            Arg *a = x->a + k;
            a->kind = *p++; a->mem = *p & 1; a->big = *p++ >> 1; a->v = get_signed(&p); a->at = (int)get_num(&p) - 1; a->n = get_num(&p);
        }
    }
}

static int load_packed(const Func *f)
{
    const Opt *x = opts + (f - m.funcs.v);
    if (!x->packed) return 0;
    if (body.cap < x->ninsns) { body.cap = x->ninsns; body.v = check(realloc(body.v, body.cap * sizeof *body.v)); }
    unpack(x, body.v);
    body.n = x->ninsns;
    return 1;
}

/* ---- blocks and liveness */

static Blk *ob;                                 /* the blocks of body, for the optimizer */
static int nob;
static void split_blocks(void)
{
    char *lead = ANEW(char, body.n + 1);
    int *at = ANEW(int, body.n + 1), i, k = NONE;
    if (body.n) lead[0] = 1;
    for (i = 0; i < body.n; i++) {
        const Insn *x = body.v + i;
        if (IS_JUMP(x->op)) {
            if (x->goal >= body.n) fail("%.*s: a jump outside the function", g.f->name.n, g.f->name.p);
            lead[x->goal] = lead[i + 1] = 1;
        } else if (x->op == O_RET || x->op == O_NORETURN) lead[i + 1] = 1;
    }
    for (nob = i = 0; i < body.n; i++) nob += lead[i];
    ob = ANEW(Blk, nob);
    for (i = 0; i < body.n; i++) {
        if (lead[i]) ob[++k].from = i;
        ob[k].to = i + 1;
        at[i] = k;
    }
    for (k = 0; k < nob; k++) {
        const Insn *x = body.v + ob[k].to - 1;
        if (IS_JUMP(x->op)) ob[k].next[ob[k].n++] = at[x->goal];
        if (x->op != O_JMP && x->op != O_RET && x->op != O_NORETURN && k + 1 < nob) ob[k].next[ob[k].n++] = k + 1;
    }
}

static int *bit, *names, nnames, words;      /* register -> its bit; bit -> register; words of a set */
static uint64_t *live_out, *live_in;            /* by block */
#define OUT(k) (live_out + (size_t)(k) * words)
#define INTO(k) (live_in + (size_t)(k) * words)
#define CLEAR(set, r) ((set)[(r) >> 6] &= ~((uint64_t)1 << ((r) & 63)))

static int number_of(int r) { if (bit[r] < 0) { bit[r] = nnames; names[nnames++] = r; } return bit[r]; }
static void liveness(void)
{
    uint64_t *kill;
    int i, j, k, n, r, u[3], changed = 1;
    bit = ANEW(int, w->nregs + 1); names = ANEW(int, w->nregs + 1); nnames = 0;
    for (i = 0; i <= w->nregs; i++) bit[i] = NONE;
    for (i = 0; i < body.n; i++) {              /* the blocks are in the order of the instructions */
        const Insn *x = body.v + i;
        for (n = uses_of(x, u), j = 0; j < n; j++) number_of(x->a[u[j]].v);
        if ((r = def_of(x)) >= 0) number_of(r);
    }
    words = (nnames + g.f->nparams) / 64 + 1;   /* share() may number a parameter too */
    live_in = ANEW(uint64_t, (size_t)nob * words); live_out = ANEW(uint64_t, (size_t)nob * words); kill = ANEW(uint64_t, (size_t)nob * words);
    for (k = 0; k < nob; k++) {
        uint64_t *in = INTO(k), *d = kill + (size_t)k * words;
        for (i = ob[k].from; i < ob[k].to; i++) {
            const Insn *x = body.v + i;
            for (n = uses_of(x, u), j = 0; j < n; j++) { r = bit[x->a[u[j]].v]; if (!HAS(d, r)) ADD(in, r); }
            if ((r = def_of(x)) >= 0) ADD(d, bit[r]);
        }
    }
    while (changed) {
        changed = 0;
        for (k = nob - 1; k >= 0; k--) {
            uint64_t *o = OUT(k), *in = INTO(k), *d = kill + (size_t)k * words;
            for (i = 0; i < ob[k].n; i++) {
                const uint64_t *t = INTO(ob[k].next[i]);
                for (j = 0; j < words; j++) {
                    uint64_t more = t[j] & ~o[j];
                    if (!more) continue;
                    o[j] |= more; in[j] |= more & ~d[j];
                    changed = 1;
                }
            }
        }
    }
}

/* ---- 1. locals to registers */

typedef struct { int lo, hi; } Span;
static int by_range(const void *a, const void *b)       /* the longer one first */
{
    const Span *x = a, *y = b;
    return x->lo != y->lo ? (x->lo < y->lo ? -1 : 1) : x->hi != y->hi ? (x->hi > y->hi ? -1 : 1) : 0;
}
static int slot_reg(int off)
{
    int i;
    for (i = 0; i < w->slots.n; i++) if (w->slots.v[i].off == off) return w->slots.v[i].reg;
    return NONE;
}
static void promote(const Func *f)
{
    typedef struct { int off, ty, load, vol; } Access;
    typedef struct { int lo, hi, plain, reg, floats32, other, load, bad; } Group;
    Mark was = mark();
    Access *acc = ANEW(Access, body.n + f->nparams);
    Span *spans = ANEW(Span, body.n + f->nparams + w->locals.n);
    int *taken = ANEW(int, body.n), nacc = 0, nspans = 0, ntaken = 0, i, k, n = 0, any = 0;
    Group *v;
    for (i = 0; i < w->locals.n; i++) { spans[nspans].lo = w->locals.v[i].off; spans[nspans++].hi = w->locals.v[i].off + w->locals.v[i].size; }
    for (k = 0; k < f->nparams; k++) {
        spans[nspans].lo = f->params[k].off; spans[nspans++].hi = f->params[k].off + type_size(f->params[k].ty);
        acc[nacc].off = f->params[k].off; acc[nacc++].ty = f->params[k].ty;
    }
    for (i = 0; i < body.n; i++) {
        const Insn *x = body.v + i;
        if (x->op == O_LD || x->op == O_ST) {
            const Arg *a = x->a + (x->op == O_LD);
            int off = (int)(int64_t)a->v;
            if (a->kind != 'L') continue;
            acc[nacc].off = off; acc[nacc].ty = x->ty; acc[nacc].vol = x->vol; acc[nacc++].load = x->op == O_LD && !IS_FLOAT(x->ty);
            spans[nspans].lo = off; spans[nspans++].hi = off + type_size(x->ty);
        } else if (x->op == O_ADDR && x->a[1].kind == 'L') taken[ntaken++] = (int)(int64_t)x->a[1].v;
    }
    qsort(spans, nspans, sizeof *spans, by_range);
    v = ANEW(Group, nspans + 1);
    /* slots that share bytes form one group; it is a scalar when all of it is one and the same span */
    for (i = 0; i < nspans; i++) {
        if (n && spans[i].lo < v[n - 1].hi) {
            v[n - 1].plain &= spans[i].lo == v[n - 1].lo;
            if (spans[i].hi > v[n - 1].hi) v[n - 1].hi = spans[i].hi;
        } else { v[n].lo = spans[i].lo; v[n].hi = spans[i].hi; v[n].plain = 1; v[n++].reg = NONE; }
    }
    for (i = 0; i < nacc; i++) {                /* what is known of the accesses at the start of each group */
        int lo = 0, hi = n;
        while (hi - lo > 1) { int mid = (lo + hi) / 2; if (v[mid].lo <= acc[i].off) lo = mid; else hi = mid; }
        if (v[lo].lo != acc[i].off) continue;
        if (acc[i].vol) v[lo].bad = 1;
        if (acc[i].load) { v[lo].load = 1; continue; }
        if (type_size(acc[i].ty) != v[lo].hi - v[lo].lo) v[lo].bad = 1;
        if (acc[i].ty == T_F32) v[lo].floats32 = 1; else v[lo].other = 1;
    }
    for (i = 0; i < ntaken; i++) {              /* the address one past an object is a valid way to reach it */
        int lo = 0, hi = n;
        while (hi - lo > 1) { int mid = (lo + hi) / 2; if (v[mid].lo <= taken[i]) lo = mid; else hi = mid; }
        for (; n && lo >= 0 && v[lo].hi >= taken[i]; lo--) if (v[lo].lo <= taken[i]) v[lo].bad |= 2;
    }
    for (i = 0; i < n; i++) {
        int size = v[i].hi - v[i].lo, kept = 0;
        if (!v[i].plain || v[i].bad & 1 || (size != 1 && size != 2 && size != 4 && size != 8)) continue;
        if (v[i].floats32 && (v[i].other || v[i].load)) continue;
        /* a parameter that is a register already stays one, whatever address is computed later */
        for (k = 0; k < f->nparams; k++) kept |= w->param_reg[k] >= 0 && f->params[k].off == v[i].lo;
        if (!kept && v[i].bad) continue;
        v[i].reg = slot_reg(v[i].lo);
        if (v[i].reg < 0) {
            Slot *x = &PUSH(w->slots);
            x->off = v[i].lo; x->reg = v[i].reg = new_reg();
        }
        any = 1;
    }
    if (!any) { release(was); return; }
    for (i = 0; i < body.n; i++) {
        Insn *x = body.v + i;
        int load = x->op == O_LD, lo = 0, hi = n, off;
        Arg a, b;
        if ((!load && x->op != O_ST) || x->a[load].kind != 'L') continue;
        off = (int)(int64_t)x->a[load].v;
        while (hi - lo > 1) { int mid = (lo + hi) / 2; if (v[mid].lo <= off) lo = mid; else hi = mid; }
        if (v[lo].lo != off || v[lo].reg < 0) continue;
        a = load ? x->a[0] : reg_arg(v[lo].reg); b = load ? reg_arg(v[lo].reg) : x->a[1];
        if (x->ty == T_F32 && load) remake(x, O_MOV, T_F32, 0, 0, a, b);        /* a register holds f32 as f64, rounded when stored */
        else remake_typed(x, x->ty, a, b);
    }
    for (k = 0; k < f->nparams; k++)
        for (w->param_reg[k] = NONE, i = 0; i < n; i++) if (v[i].lo == f->params[k].off) w->param_reg[k] = v[i].reg;
    for (i = k = 0; i < w->locals.n; i++) {
        int lo = 0, hi = n;
        while (hi - lo > 1) { int mid = (lo + hi) / 2; if (v[mid].lo <= w->locals.v[i].off) lo = mid; else hi = mid; }
        if (v[lo].lo != w->locals.v[i].off || v[lo].reg < 0) w->locals.v[k++] = w->locals.v[i];
    }
    w->locals.n = k;
    /* the frame keeps its layout and loses the part nobody uses any more */
    w->frame = 0;
    for (i = 0; i < n; i++) if (v[i].reg < 0 && -v[i].lo > w->frame) w->frame = -v[i].lo;
    for (i = 0; i < ntaken; i++) if (-taken[i] > w->frame) w->frame = -taken[i];
    release(was);
}

/* ---- 2. constants and ranges */

enum { ANY, RANGE, BITS64 };                    /* BITS64: a float known exactly, its bits in lo */
typedef struct { int64_t lo, hi; int kind; } Val;
typedef struct { int64_t lo, hi; int reg, kind; } Known;
typedef struct { Known *v; int n, cap, seen, visits, queued; } Entry;
static Val *st;                                 /* register -> what is known of it here */
static int *held, nheld;                        /* the registers of st that may be known */

static Val val(int64_t lo, int64_t hi) { Val v; v.lo = lo; v.hi = hi; v.kind = RANGE; return v; }
static Val any_val(void) { Val v; v.lo = v.hi = 0; v.kind = ANY; return v; }
static Val type_range(int ty)                   /* of a register, which is an i64 pattern */
{
    int bits = BITS(ty);
    if (bits == 64) return val(INT64_MIN, INT64_MAX);
    return SIGNED(ty) ? val(-((int64_t)1 << (bits - 1)), ((int64_t)1 << (bits - 1)) - 1) : val(0, ((int64_t)1 << bits) - 1);
}
static int inside(Val v, Val box) { return box.lo <= v.lo && v.hi <= box.hi; }
static int is_const(Val v) { return v.kind == RANGE && v.lo == v.hi; }

static void st_set(int r, Val v)
{
    int i;
    if (v.kind == RANGE && v.lo == INT64_MIN && v.hi == INT64_MAX) v.kind = ANY;
    if (v.kind != ANY && st[r].kind == ANY) held[nheld++] = r;
    else if (v.kind == ANY && st[r].kind != ANY) {      /* its place in held stays, once */
        st[r].kind = ANY; st[r].lo = 0; st[r].hi = 0;
        for (i = nheld - 1; held[i] != r; i--) {}
        held[i] = held[--nheld];
        return;
    }
    st[r] = v;
}
static void st_load(const Entry *e)
{
    int i;
    for (i = 0; i < nheld; i++) st[held[i]].kind = ANY;
    nheld = 0;
    for (i = 0; e && i < e->n; i++) {
        Val v;
        v.lo = e->v[i].lo; v.hi = e->v[i].hi; v.kind = e->v[i].kind;
        st[e->v[i].reg] = v;
        held[nheld++] = e->v[i].reg;
    }
}

static Val raw(const Arg *a)
{
    if (a->kind == '#' || a->kind == '$') return val((int64_t)a->v, (int64_t)a->v);
    if (a->kind == 'r' && st[a->v].kind == RANGE) return st[a->v];
    return any_val();
}
static Val normal(const Arg *a, int ty)         /* the operand as push_int(a, ty) gives it */
{
    Val v = raw(a), box = type_range(ty);
    if (v.kind == ANY) return box;
    if (v.lo == v.hi) { int64_t k = norm_const(v.lo, ty); return val(k, k); }
    return inside(v, box) ? v : box;
}
static uint64_t bits_of(double x) { uint64_t v; memcpy(&v, &x, 8); return v; }
static int fval(const Arg *a, double *x)        /* a float operand known exactly; a NaN keeps its payload: not folded */
{
    uint64_t v;
    if (a->kind == 'f') v = a->v;
    else if (a->kind == '#') { *x = a->big ? (double)a->v : (double)(int64_t)a->v; return 1; }
    else if (a->kind == 'r' && st[a->v].kind == BITS64) v = st[a->v].lo;
    else return 0;
    memcpy(x, &v, 8);
    return *x == *x;
}
static Val float_val(double x, int ty)
{
    Val v = any_val();
    if (x != x) return v;
    if (ty == T_F32) {
        float y = x;
        double z = y;
        if (z != x && z - z != 0) return v;     /* too large */
        x = z;
    }
    v.kind = BITS64; v.lo = bits_of(x);
    return v;
}

static int rodata(uint64_t addr, int n, uint64_t *v)
{
    int i;
    for (i = 0; i < elf.nsections; i++) {
        const Section *x = elf.sections + i;
        if (addr < x->addr || addr - x->addr > x->size || (uint64_t)n > x->size - (addr - x->addr)) continue;
        if (x->type != 1 || !x->size || x->flags & 1 || !is_data(x)) continue;
        *v = le(x->off + (addr - x->addr), n);
        return 1;
    }
    return 0;
}

static uint64_t magnitude(int64_t v) { return v < 0 ? -(uint64_t)v : (uint64_t)v; }
static int times(int64_t a, int64_t b, int64_t *r)
{
    uint64_t x = magnitude(a), y = magnitude(b), p;
    if (y >> 32) { p = x; x = y; y = p; }
    if (y >> 32 || (x >> 32) * y >> 32) return 0;
    p = (x >> 32) * y << 32;
    if (p + (uint32_t)x * y < p) return 0;
    p += (uint32_t)x * y;
    if ((a < 0) != (b < 0)) { if (p > (uint64_t)1 << 63) return 0; *r = (int64_t)-p; }
    else { if (p > INT64_MAX) return 0; *r = p; }
    return 1;
}
static int plus(int64_t a, int64_t b, int64_t *r)
{
    if (b > 0 ? a > INT64_MAX - b : a < INT64_MIN - b) return 0;
    *r = a + b;
    return 1;
}
static int minus(int64_t a, int64_t b, int64_t *r)
{
    if (b > 0 ? a < INT64_MIN + b : a > INT64_MAX + b) return 0;
    *r = a - b;
    return 1;
}
static uint64_t ones(int64_t v) { uint64_t m = 0; while ((uint64_t)v > m) m = m << 1 | 1; return m; }

static Val value_of(const Insn *x)              /* what x writes to its register */
{
    const Arg *a = x->a;
    int o = x->op, ty = x->ty, sign, t, i;
    Val v, y;
    double p, q;
    switch (o) {
    case O_MOV:
        if (a[1].kind == 'r') return st[a[1].v];
        if (IS_FLOAT(ty)) return fval(a + 1, &p) ? float_val(p, T_F64) : any_val();
        return a[1].kind == '#' || a[1].kind == 'f' ? normal(a + 1, ty) : raw(a + 1);
    case O_LD:
        if (IS_FLOAT(ty)) return any_val();
        if (!x->vol) {
            uint64_t data;
            v = raw(a + 1);
            if (is_const(v) && rodata(v.lo, type_size(ty), &data)) { v.lo = v.hi = norm_const(data, ty); return v; }
        }
        return type_range(ty);
    case O_ADDR: return a[1].kind == '$' ? raw(a + 1) : any_val();
    case O_CALL: return IS_INT(ty) ? type_range(ty) : any_val();
    case O_VASTART: case O_CVTSAT: case O_VLASIZE: case O_NEG: return any_val();
    case O_CVT:
        if (IS_FLOAT(ty)) return !IS_FLOAT(x->ty2) ? type_range(x->ty2) : fval(a + 1, &p) ? float_val(p, x->ty2) : any_val();
        v = normal(a + 1, ty);
        if (IS_FLOAT(x->ty2)) {
            if (v.lo != v.hi || magnitude(v.lo) >= (uint64_t)1 << (x->ty2 == T_F32 ? 24 : 53) || (ty == T_U64 && v.lo < 0)) return any_val();
            return float_val((double)v.lo, T_F64);
        }
        if (v.lo == v.hi) { v.lo = v.hi = norm_const(v.lo, x->ty2); return v; }
        return inside(v, type_range(x->ty2)) ? v : type_range(x->ty2);
    }
    if (IS_FLOAT(ty)) {
        int known = fval(a + 1, &p);
        known &= fval(a + 2, &q);
        if (is_compare(o)) {
            if (!known) return val(0, 1);
            i = o == O_EQ ? p == q : o == O_NE ? p != q : o == O_LT ? p < q : o == O_LE ? p <= q : o == O_GT ? p > q : p >= q;
            return val(i, i);
        }
        if (ty == T_F32 || !known || (o == O_DIV && q == 0)) return any_val();
        return float_val(o == O_ADD ? p + q : o == O_SUB ? p - q : o == O_MUL ? p * q : p / q, T_F64);
    }
    if (is_wrap(o)) {
        v = raw(a + 1); y = raw(a + 2);
        if (o == O_SHL && is_const(y)) y.lo = y.hi = y.lo & (x->width - 1);
        if (is_const(v) && is_const(y)) {
            uint64_t b = v.lo, d = y.lo;
            b = o == O_ADD ? b + d : o == O_SUB ? b - d : o == O_MUL ? b * d : o == O_AND ? b & d : o == O_OR ? b | d : o == O_XOR ? b ^ d
                : b << d;
            return val((int64_t)b, (int64_t)b);
        }
        if (o == O_AND) {
            int up = v.kind == RANGE && v.lo >= 0, down = y.kind == RANGE && y.lo >= 0;
            if (!up && !down) return any_val();
            return val(0, !down || (up && v.hi < y.hi) ? v.hi : y.hi);
        }
        if (v.kind == ANY || y.kind == ANY) return any_val();
        if (o == O_ADD) return plus(v.lo, y.lo, &v.lo) && plus(v.hi, y.hi, &v.hi) ? v : any_val();
        if (o == O_SUB) { Val r = v; return minus(v.lo, y.hi, &r.lo) && minus(v.hi, y.lo, &r.hi) ? r : any_val(); }
        if (o == O_MUL) {
            int64_t r[4], lo, hi;
            if (!times(v.lo, y.lo, r) || !times(v.lo, y.hi, r + 1) || !times(v.hi, y.lo, r + 2) || !times(v.hi, y.hi, r + 3)) return any_val();
            for (lo = hi = r[0], i = 1; i < 4; i++) { if (r[i] < lo) lo = r[i]; if (r[i] > hi) hi = r[i]; }
            return val(lo, hi);
        }
        if (o == O_SHL) {
            if (y.lo != y.hi || v.hi > INT64_MAX >> y.lo || v.lo < INT64_MIN >> y.lo) return any_val();
            return val((int64_t)((uint64_t)v.lo << y.lo), (int64_t)((uint64_t)v.hi << y.lo));
        }
        if (v.lo < 0 || y.lo < 0) return any_val();
        return val(0, (int64_t)(ones(v.hi) | ones(y.hi)));
    }
    sign = !(o == O_UDIV || o == O_UMOD || o == O_SHR || (o >= O_ULT && o <= O_UGE));
    t = INT_TYPE(x->width, sign);
    v = normal(a + 1, t);
    if (x->width == 64 && !sign) {              /* the i64 pattern is not the u64 value */
        y = normal(a + 2, t);
        if (v.lo < 0 || y.lo < 0) return is_compare(o) ? val(0, 1) : any_val();
    }
    if (o == O_SAR || o == O_SHR) {
        y = raw(a + 2);
        if (is_const(y)) { int s = y.lo & (x->width - 1); return val(v.lo >> s, v.hi >> s); }
        return val(v.lo < 0 ? v.lo : 0, v.hi > 0 ? v.hi : 0);
    }
    y = normal(a + 2, t);
    if (is_divide(o)) {
        uint64_t d = magnitude(y.lo);
        if (y.lo != y.hi || !y.lo) return any_val();
        if (o == O_DIV || o == O_UDIV) {
            int64_t r[2], from[2];
            from[0] = v.lo; from[1] = v.hi;
            for (i = 0; i < 2; i++) {
                uint64_t k = magnitude(from[i]) / d;
                if ((from[i] < 0) == (y.lo < 0) && k > INT64_MAX && !(v.lo == v.hi && x->width == 64)) return any_val();
                r[i] = (int64_t)((from[i] < 0) == (y.lo < 0) ? k : -k);
            }
            return val(r[0] < r[1] ? r[0] : r[1], r[0] < r[1] ? r[1] : r[0]);
        }
        if (v.lo == v.hi) { uint64_t k = magnitude(v.lo) % d; v.lo = v.hi = (int64_t)(v.lo < 0 ? -k : k); return v; }
        return val(v.lo >= 0 ? 0 : -(int64_t)(d - 1), v.hi <= 0 ? 0 : (int64_t)(d - 1));
    }
    if (o >= O_ULT) o += O_LT - O_ULT;
    if (v.lo == v.hi && y.lo == y.hi) {
        i = o == O_EQ ? v.lo == y.lo : o == O_NE ? v.lo != y.lo : o == O_LT ? v.lo < y.lo : o == O_LE ? v.lo <= y.lo : o == O_GT ? v.lo > y.lo
            : v.lo >= y.lo;
        return val(i, i);
    } else {
        int yes = 0, no = 0, apart = v.hi < y.lo || y.hi < v.lo;
        switch (o) {
        case O_LT: yes = v.hi < y.lo; no = v.lo >= y.hi; break;
        case O_LE: yes = v.hi <= y.lo; no = v.lo > y.hi; break;
        case O_GT: yes = v.lo > y.hi; no = v.hi <= y.lo; break;
        case O_GE: yes = v.lo >= y.hi; no = v.hi < y.lo; break;
        case O_EQ: no = apart; break;
        case O_NE: yes = apart; break;
        }
        return yes ? val(1, 1) : no ? val(0, 0) : val(0, 1);
    }
}
static void step(const Insn *x) { int d = def_of(x); if (d >= 0) st_set(d, value_of(x)); }

/* The only successor that a branch with a known condition takes, or NONE */
static int decided(const Insn *x, const Blk *b)
{
    Val v;
    if ((x->op != O_BZ && x->op != O_BNZ) || b->n != 2) return NONE;
    v = raw(x->a);
    if (v.kind == ANY || (v.lo <= 0 && v.hi >= 0 && !(v.lo == 0 && v.hi == 0))) return NONE;
    return (v.lo == 0 && v.hi == 0) == (x->op == O_BZ) ? 0 : 1;
}


static int same_val(Val a, const Known *b) { return a.kind == b->kind && a.lo == b->lo && (a.hi == b->hi || a.kind == BITS64); }

/* What came to block t from one more way: only what holds on all ways stays; 1 if that is less than before */
static int merge(Entry *to)
{
    static const int64_t steps[][2] = { { 0, 1 }, { 0, 127 }, { 0, 255 }, { -128, 127 }, { 0, 65535 }, { -32768, 32767 },
        { 0, INT32_MAX }, { INT32_MIN, INT32_MAX }, { 0, UINT32_MAX }, { INT32_MIN, UINT32_MAX } };
    int i, k, n = 0, changed = 0;
    to->visits++;
    for (i = 0; i < to->n; i++) {
        Known y = to->v[i];
        Val v = st[y.reg];
        if (!same_val(v, &y)) {
            if (v.kind != RANGE || y.kind != RANGE) { changed = 1; continue; }
            if (v.lo > y.lo) v.lo = y.lo;
            if (v.hi < y.hi) v.hi = y.hi;
            if (!same_val(v, &y)) {
                changed = 1;
                if (to->visits > 2) {           /* a growing range goes up these steps, so the end is reached quickly */
                    for (k = 0; k < 10 && (v.lo < steps[k][0] || v.hi > steps[k][1]); k++) {}
                    if (k == 10) continue;
                    v.lo = steps[k][0]; v.hi = steps[k][1];
                }
                y.lo = v.lo; y.hi = v.hi;
            }
        }
        to->v[n++] = y;
    }
    to->n = n;
    return changed;
}
static Entry *solve(void)                       /* what is known at the start of every block reached, or NULL if too large */
{
    char *written = ANEW(char, w->nregs + 1);
    Entry *e;
    int *work, nwork = 0, i, j, k, n = 0;
    st = ANEW(Val, w->nregs + 1); held = ANEW(int, w->nregs + 1); nheld = 0;
    for (i = 0; i < body.n; i++) if ((k = def_of(body.v + i)) >= 0 && !written[k]) { written[k] = 1; n++; }
    if ((int64_t)nob * n > MAX_WORK) return NULL;
    liveness();
    e = ANEW(Entry, nob + 1); work = ANEW(int, nob + 1);
    e[0].seen = 1;
    if (nob) work[nwork++] = 0;
    while (nwork) {
        int go;
        k = work[--nwork];
        e[k].queued = 0;
        st_load(e + k);
        for (i = ob[k].from; i < ob[k].to; i++) step(body.v + i);
        go = decided(body.v + ob[k].to - 1, ob + k);
        for (j = 0; j < ob[k].n; j++) {
            int t = ob[k].next[j];
            Entry *to = e + t;
            if (go >= 0 && j != go) continue;
            if (!to->seen) {
                to->seen = 1;
                for (n = i = 0; i < nheld; i++) n += HAS(INTO(t), bit[held[i]]);
                to->v = ANEW(Known, n);
                for (i = 0; i < nheld; i++) {
                    Known *y = to->v + to->n;
                    if (!HAS(INTO(t), bit[held[i]])) continue;
                    y->reg = held[i]; y->lo = st[held[i]].lo; y->hi = st[held[i]].hi; y->kind = st[held[i]].kind;
                    to->n++;
                }
            } else if (!merge(to)) continue;
            if (!to->queued) { to->queued = 1; work[nwork++] = t; }
        }
    }
    return e;
}

/* x with what is known of its operands; 1 if that is another instruction */
static int simplify(Insn *x)
{
    int o = x->op, d = def_of(x), is_float = float_operand(x), i, n, u[3], in_memory, changed = 0;
    Arg *a = x->a;
    if (d >= 0 && removable(x)) {
        Val v = value_of(x);
        if (v.kind == BITS64) {
            if (o == O_MOV && (a[1].kind == '#' || a[1].kind == 'f')) return 0;
            remake(x, O_MOV, T_F64, 0, 0, a[0], float_arg(v.lo));
            return 1;
        }
        if (is_const(v)) {
            if (o == O_MOV && is_num(a + 1, v.lo)) return 0;
            remake(x, O_MOV, T_I64, 0, 0, a[0], num_arg(v.lo));
            return 1;
        }
    }
    for (n = uses_of(x, u), i = 0; i < n; i++) {
        Arg *b = a + u[i];
        Val v = st[b->v];
        if (v.kind == ANY || (o == O_CALL && u[i] == 1)) continue;
        if (v.kind == BITS64) { if (is_float) { *b = float_arg(v.lo); changed = 1; } }
        else if (is_const(v) && !is_float) {
            if (b->mem ? v.lo < 0 || v.lo > UINT32_MAX : o == O_COPY) continue;
            in_memory = b->mem; *b = num_arg(v.lo); b->mem = in_memory;
            changed = 1;
        }
    }
    if (o == O_CVT && !IS_FLOAT(x->ty) && !IS_FLOAT(x->ty2) && a[1].kind == 'r') {
        Val v = raw(a + 1);
        if ((v.kind == RANGE && inside(v, type_range(x->ty)) && inside(v, type_range(x->ty2))) || (BITS(x->ty) == 64 && BITS(x->ty2) == 64)) {
            remake(x, O_MOV, T_I64, 0, 0, a[0], a[1]);
            return 1;
        }
    }
    if (!IS_FLOAT(x->ty)) {
        if (((o == O_ADD || o == O_SUB || o == O_OR || o == O_XOR || o == O_SHL) && is_num(a + 2, 0)) || (o == O_MUL && is_num(a + 2, 1))) {
            remake(x, O_MOV, T_I64, 0, 0, a[0], a[1]);
            return 1;
        }
        if ((o == O_ADD || o == O_OR || o == O_XOR) && is_num(a + 1, 0)) {
            remake(x, O_MOV, T_I64, 0, 0, a[0], a[2]);
            return 1;
        }
    }
    return changed;
}
static int rewrite(void)                        /* folds all that the states allow; 1 if the code has changed */
{
    Mark was = mark();
    Entry *e;
    int i, k, changed = 0;
    split_blocks();
    e = solve();
    begin();
    for (k = 0; k < nob; k++) {
        if (e && !e[k].seen) {                  /* unreachable */
            for (i = ob[k].from; i < ob[k].to; i++) moved[i] = made.n;
            changed = 1;
            continue;
        }
        st_load(e ? e + k : NULL);
        for (i = ob[k].from; i < ob[k].to; i++) {
            const Insn *x = body.v + i;
            Insn y;
            moved[i] = made.n;
            if (x->op == O_CLAIM) continue;
            if (x->op == O_BZ || x->op == O_BNZ) {
                int go = decided(x, ob + k);
                if (go >= 0) {
                    changed = 1;
                    if (go || ob[k].next[0] == ob[k].next[1]) continue;
                    y = *x;
                    y.op = O_JMP; y.nargs = 0;
                    PUSH(made) = y;
                    continue;
                }
            }
            y = *x;
            changed |= simplify(&y);
            step(x);
            PUSH(made) = y;
        }
    }
    finish();
    release(was);
    return changed;
}

/* ---- 3. copies, unread results */

static void copies(void)                        /* inside a block the source of a copy is read instead of the copy */
{
    Mark was = mark();
    int *src, *users, *list, i, j, k, n, u[3];
    split_blocks();
    src = ANEW(int, w->nregs + 1);              /* copy -> source + 1 */
    users = ANEW(int, w->nregs + 1);            /* source -> how many copies */
    list = ANEW(int, body.n + 1);               /* the registers that are copies */
    for (k = 0; k < nob; k++) {
        int nlist = 0;
        for (i = ob[k].from; i < ob[k].to; i++) {
            Insn *x = body.v + i;
            int d = def_of(x);
            for (n = uses_of(x, u), j = 0; j < n; j++) if (src[x->a[u[j]].v]) x->a[u[j]].v = src[x->a[u[j]].v] - 1;
            if (d < 0) continue;
            if (src[d] || users[d]) {
                for (n = j = 0; j < nlist; j++) {
                    int copy = list[j];
                    if (copy == d || src[copy] == d + 1) { users[src[copy] - 1]--; src[copy] = 0; }
                    else list[n++] = copy;
                }
                nlist = n;
            }
            if (x->op == O_MOV && x->a[1].kind == 'r' && (int)x->a[1].v != d) {
                src[d] = x->a[1].v + 1; users[x->a[1].v]++;
                list[nlist++] = d;
            }
        }
        for (j = 0; j < nlist; j++) { users[src[list[j]] - 1] = 0; src[list[j]] = 0; }
    }
    release(was);
}

static int dead(void)                           /* drops the instructions whose only effect is an unread result */
{
    Mark was = mark();
    char *drop;
    int i, j, k, n, u[3], any = 0;
    split_blocks();
    liveness();
    drop = ANEW(char, body.n + 1);
    for (k = 0; k < nob; k++) {
        uint64_t *live = OUT(k);
        for (i = ob[k].to - 1; i >= ob[k].from; i--) {
            const Insn *x = body.v + i;
            int d = def_of(x);
            if (d >= 0) {
                if (removable(x) && (!HAS(live, bit[d]) || (x->op == O_MOV && x->a[1].kind == 'r' && (int)x->a[1].v == d))) {
                    drop[i] = 1; any = 1;
                    continue;
                }
                CLEAR(live, bit[d]);
            }
            for (n = uses_of(x, u), j = 0; j < n; j++) ADD(live, bit[x->a[u[j]].v]);
        }
    }
    if (any) {
        begin();
        for (i = 0; i < body.n; i++) { moved[i] = made.n; if (!drop[i]) PUSH(made) = body.v[i]; }
        finish();
    }
    release(was);
    return any;
}

/* ---- 5. structs of the frame */

/* Which registers hold an address of the frame: inside a block, or anywhere when the register has a single definition */
static struct { int *count, *here, *here_in, *once; char *is_once; int block, *list, nlist; } fr;
static void fr_start(const Func *f)
{
    int i, d;
    fr.count = ANEW(int, w->nregs + 1); fr.here = ANEW(int, w->nregs + 1); fr.here_in = ANEW(int, w->nregs + 1);
    fr.once = ANEW(int, w->nregs + 1); fr.is_once = ANEW(char, w->nregs + 1); fr.list = ANEW(int, body.n + 1);
    fr.block = fr.nlist = 0;
    for (i = 0; i < f->nparams; i++) if (w->param_reg[i] >= 0) fr.count[w->param_reg[i]] = 1;
    for (i = 0; i < body.n; i++) if ((d = def_of(body.v + i)) >= 0) fr.count[d]++;
}
static void fr_block(void) { fr.block++; fr.nlist = 0; }
static int fr_off(const Arg *a, int *off)
{
    if (a->kind != 'r') return 0;
    if (fr.here_in[a->v] == fr.block) { *off = fr.here[a->v]; return 1; }
    *off = fr.once[a->v];
    return fr.is_once[a->v];
}
static void fr_step(const Insn *x)
{
    int d = def_of(x);
    if (d < 0) return;
    fr.here_in[d] = 0;
    if (x->op != O_ADDR || x->a[1].kind != 'L') return;
    fr.here[d] = (int)(int64_t)x->a[1].v; fr.here_in[d] = fr.block;
    fr.list[fr.nlist++] = d;
    if (fr.count[d] == 1) { fr.once[d] = fr.here[d]; fr.is_once[d] = 1; }
}

static int frame_refs(const Func *f)            /* [r] -> [L..], and the address arithmetic with constants */
{
    Mark was = mark();
    int i, k, v, changed = 0;
    split_blocks();
    fr_start(f);
    for (k = 0; k < nob; k++) {
        fr_block();
        for (i = ob[k].from; i < ob[k].to; i++) {
            Insn *x = body.v + i;
            Arg *a = x->a;
            if (x->op == O_LD || x->op == O_ST) {
                Arg *p = a + (x->op == O_LD);
                if (fr_off(p, &v)) { *p = slot_arg(v, 1); changed = 1; }
            } else if (x->op == O_ADD && !IS_FLOAT(x->ty) && x->width == 64 && a[2].kind == '#' && fr_off(a + 1, &v)) {
                if (!a[2].big && (int64_t)a[2].v < 1 << 24 && (int64_t)a[2].v > -(1 << 24)) {
                    remake(x, O_ADDR, T_NONE, 0, 0, a[0], slot_arg(v + (int)(int64_t)a[2].v, 0));
                    changed = 1;
                }
            } else if (x->op == O_MOV && !IS_FLOAT(x->ty) && fr_off(a + 1, &v)) {
                remake(x, O_ADDR, T_NONE, 0, 0, a[0], slot_arg(v, 0));
                changed = 1;
            }
            fr_step(x);
        }
    }
    release(was);
    return changed;
}

/* A copy of a small struct from or to an object of the frame that is only read and written by its fields becomes the
   copies of the fields; promote() then keeps the fields in registers. */
typedef struct { int insn, d, s, n, has_d, has_s, npieces, off[12], size[12]; } Copy;
typedef struct { int obj, off, size; } Field;   /* off: from the start of the object */
static Span *objs;
static int nobjs, *up;
static int obj_at(int off)
{
    int lo = 0, hi = nobjs;
    while (lo < hi) { int mid = (lo + hi) / 2; if (objs[mid].lo <= off) lo = mid + 1; else hi = mid; }
    return lo - 1;
}
static int root(int x) { while (up[x] != x) x = up[x]; return x; }
static int by_field(const void *a, const void *b)       /* the larger one first */
{
    const Field *x = a, *y = b;
    return x->obj != y->obj ? (x->obj < y->obj ? -1 : 1) : x->off != y->off ? (x->off < y->off ? -1 : 1) : y->size - x->size;
}
/* The pieces of copy x, which starts at first in the object; 0 when they do not fit the fields v */
static int make_pieces(Copy *x, int al, int first, const Field *v, int n)
{
    int i, at = first, end = first + x->n, q;
    x->npieces = 0;
    for (i = 0; i < n; i++) if (v[i].off < first && first < v[i].off + v[i].size) return 0;
    for (i = 0; i <= n; i++) {
        int off = i < n ? v[i].off : end, size = i < n ? v[i].size : 0;
        if (i < n && (off < first || off >= end)) continue;
        if (off < at) return 0;
        while (at < off) {                      /* bytes that no field covers */
            for (q = 8; q > (al > 1 ? al : 1) || at % q || at + q > off; q /= 2) {}
            if (x->npieces == 12) return 0;
            x->off[x->npieces] = at - first; x->size[x->npieces++] = q;
            at += q;
        }
        if (!size) continue;
        if (x->npieces == 12) return 0;
        x->off[x->npieces] = off - first; x->size[x->npieces++] = size;
        at = off + size;
    }
    return at == end;
}
static Arg side(const Insn *x, const Arg *a, int in_frame, int off, int o)      /* the address of a field */
{
    Arg r = *a;
    if (in_frame) return slot_arg(off + o, 1);
    if (o) {
        Insn y = *x;
        r = reg_arg(new_reg());
        remake(&y, O_ADD, T_OTHER, 0, 64, r, *a);
        y.nargs = 3; y.a[2] = num_arg(o);
        PUSH(made) = y;
    }
    r.mem = 1;
    return r;
}
static int split_copies(const Func *f)
{
    Mark was = mark();
    Copy *copy;
    Field *fields;
    Span *spans;
    int *escaped, i, j, k, n, v, ncopies = 0, nfields = 0, nspans = 0, nescaped = 0, any = 0, u[3];
    char *bad, *odd;                            /* by object; odd: it has a field of type float */
    for (i = 0; i < body.n; i++) ncopies += body.v[i].op == O_COPY;
    if (!ncopies) return 0;
    split_blocks();
    liveness();
    fr_start(f);
    for (k = 0; k < nob; k++) {                 /* single definitions first: any order of blocks */
        fr_block();
        for (i = ob[k].from; i < ob[k].to; i++) fr_step(body.v + i);
    }
    copy = ANEW(Copy, ncopies); fields = ANEW(Field, body.n); escaped = ANEW(int, 4 * body.n);
    spans = ANEW(Span, 2 * body.n + w->locals.n + f->nparams);
    ncopies = 0;
    for (i = 0; i < w->locals.n; i++) { spans[nspans].lo = w->locals.v[i].off; spans[nspans++].hi = w->locals.v[i].off + w->locals.v[i].size; }
    for (k = 0; k < f->nparams; k++) { spans[nspans].lo = f->params[k].off; spans[nspans++].hi = f->params[k].off + type_size(f->params[k].ty); }
    for (k = 0; k < nob; k++) {
        fr_block();
        for (i = ob[k].from; i < ob[k].to; i++) {
            const Insn *x = body.v + i;
            if (x->op == O_LD || x->op == O_ST) {
                const Arg *a = x->a + (x->op == O_LD);
                if (a->kind == 'L') {
                    v = (int)(int64_t)a->v;
                    fields[nfields].off = v; fields[nfields].size = type_size(x->ty); fields[nfields++].obj = x->ty;
                    spans[nspans].lo = v; spans[nspans++].hi = v + type_size(x->ty);
                    if (x->vol) escaped[nescaped++] = v;
                } else if (fr_off(a, &v)) escaped[nescaped++] = v;
                if (x->op == O_ST && fr_off(x->a + 1, &v)) escaped[nescaped++] = v;
            } else if (x->op == O_COPY) {
                Copy *y = copy + ncopies;
                y->insn = i; y->n = x->a[2].v;
                y->has_d = fr_off(x->a, &y->d); y->has_s = fr_off(x->a + 1, &y->s);
                if (y->has_d) { spans[nspans].lo = y->d; spans[nspans++].hi = y->d + y->n; }
                if (y->has_s) { spans[nspans].lo = y->s; spans[nspans++].hi = y->s + y->n; }
                ncopies += y->has_d || y->has_s;
            } else for (n = uses_of(x, u), j = 0; j < n; j++) if (fr_off(x->a + u[j], &v)) escaped[nescaped++] = v;
            fr_step(x);
        }
        for (j = 0; j < fr.nlist; j++) {        /* an address that leaves its block */
            int r = fr.list[j];
            if (fr.here_in[r] == fr.block && !fr.is_once[r] && HAS(OUT(k), bit[r])) escaped[nescaped++] = fr.here[r];
        }
    }
    if (!ncopies) { release(was); return 0; }
    qsort(spans, nspans, sizeof *spans, by_range);
    objs = spans;
    for (nobjs = i = 0; i < nspans; i++) {
        if (nobjs && spans[i].lo < objs[nobjs - 1].hi) { if (spans[i].hi > objs[nobjs - 1].hi) objs[nobjs - 1].hi = spans[i].hi; }
        else objs[nobjs++] = spans[i];
    }
    up = ANEW(int, nobjs); bad = ANEW(char, nobjs); odd = ANEW(char, nobjs);
    for (i = 0; i < nobjs; i++) up[i] = i;
    for (i = 0; i < nescaped; i++) { k = obj_at(escaped[i]); if (k >= 0 && escaped[i] <= objs[k].hi) bad[k] = 1; }
    for (i = 0; i < ncopies; i++) {
        const Copy *y = copy + i;
        if (y->has_d && y->has_s) {
            int a = obj_at(y->d), b = obj_at(y->s);
            if (bad[a] || bad[b]) continue;
            if (y->d - objs[a].lo != y->s - objs[b].lo || y->n > 64) bad[a] = bad[b] = 1;
            else up[root(a)] = root(b);
        } else if (y->n > 64) bad[obj_at(y->has_d ? y->d : y->s)] = 1;
    }
    for (n = i = 0; i < nfields; i++) {         /* the fields of an object and of all that it is copied to and from */
        Field y = fields[i];
        k = obj_at(y.off);
        if (bad[k]) continue;
        if (y.obj == T_F32) odd[root(k)] = 1;
        y.off -= objs[k].lo; y.obj = root(k);
        fields[n++] = y;
    }
    qsort(fields, n, sizeof *fields, by_field);
    for (nfields = i = 0; i < n; i++)
        if (!nfields || fields[i].obj != fields[nfields - 1].obj || fields[i].off != fields[nfields - 1].off) fields[nfields++] = fields[i];
    for (i = 0; i < nobjs; i++) if (bad[i] && up[i] != i) odd[root(i)] = 1;
    for (i = 0; i < ncopies; i++) {
        Copy *y = copy + i;
        int from, to, of_d = y->has_d && !bad[obj_at(y->d)];
        if (!of_d && !(y->has_s && !bad[obj_at(y->s)])) continue;
        k = obj_at(of_d ? y->d : y->s);
        if (odd[root(k)]) continue;
        for (from = 0; from < nfields && fields[from].obj != root(k); from++) {}
        for (to = from; to < nfields && fields[to].obj == root(k); to++) {}
        if (!make_pieces(y, body.v[y->insn].al, (of_d ? y->d : y->s) - objs[k].lo, fields + from, to - from)) { y->npieces = 0; continue; }
        y->npieces++;                           /* 0 is for a copy that stays */
        any = 1;
    }
    if (!any) { release(was); return 0; }
    begin();
    for (i = k = 0; i < body.n; i++) {
        const Insn *x = body.v + i;
        moved[i] = made.n;
        while (k < ncopies && copy[k].insn < i) k++;
        if (k == ncopies || copy[k].insn != i || !copy[k].npieces) { PUSH(made) = *x; continue; }
        for (j = 0; j < copy[k].npieces - 1; j++) {
            int q = copy[k].size[j], ty = q == 8 ? T_I64 : q == 4 ? T_I32 : q == 2 ? T_I16 : T_I8;
            Arg value = reg_arg(new_reg()), a;
            Insn y = *x;
            a = side(x, x->a + 1, copy[k].has_s, copy[k].s, copy[k].off[j]);
            remake(&y, O_LD, ty, 0, 0, value, a);
            PUSH(made) = y;
            a = side(x, x->a, copy[k].has_d, copy[k].d, copy[k].off[j]);
            remake(&y, O_ST, ty, 0, 0, a, value);
            PUSH(made) = y;
        }
    }
    finish();
    release(was);
    return 1;
}

/* ---- 4. small functions into their callers */

typedef struct { int func, base; } Area;        /* one place in the frame for each callee */

static int inline_calls(const Func *f)
{
    Mark was = mark();
    ARRAY(Area) areas = { 0 };
    int *args = NULL, nargs = 0, cap = 0;       /* argument number -> position in made + 1 */
    int i, j, k, budget = INLINE_GROWTH, changed = 0;
    begin();
    for (i = 0; i < body.n; i++) {
        const Insn *x = body.v + i;
        const Func *callee;
        const Opt *q;
        Insn *code;
        int first, base, n, *to, here = nargs, fits;
        moved[i] = made.n;
        if (x->op == O_ARG) {
            k = x->a[0].v;
            if (k >= cap) {
                int *more = ANEW(int, 2 * k + 16);
                if (nargs) memcpy(more, args, nargs * sizeof(int));
                args = more; cap = 2 * k + 16;
            }
            while (nargs <= k) args[nargs++] = 0;
            args[k] = made.n + 1;
        }
        if (x->op != O_CALL) { PUSH(made) = *x; continue; }
        nargs = 0;
        callee = is_direct(x) ? func_at(x->a[1].v) : NULL;
        q = callee ? opts + (callee - m.funcs.v) : NULL;
        fits = callee && callee != f && q->on && q->state == 2 && q->small && q->ninsns <= budget && here == callee->nparams;
        for (k = 0; fits && k < here; k++) fits = args[k] && made.v[args[k] - 1].ty == callee->params[k].ty;
        if (!fits) { PUSH(made) = *x; continue; }
        for (k = 0; k < areas.n && areas.v[k].func != callee - m.funcs.v; k++) {}
        if (k == areas.n) {
            Area *y = &PUSH(areas);
            y->func = callee - m.funcs.v;
            y->base = base = (w->extent + 15) & ~15;
            w->extent = base + ((q->extent + 15) & ~15);
            for (j = 0; j < q->locals.n; j++) { Local *z = &PUSH(w->locals); *z = q->locals.v[j]; z->off -= base; }
            if (q->frame && base + q->frame > w->frame) w->frame = base + q->frame;
        }
        base = areas.v[k].base;
        first = w->nregs;                       /* the registers of the callee go on from here */
        w->nregs += q->nregs;
        n = q->ninsns;
        for (k = 0; k < here; k++) {            /* an argument becomes the parameter */
            Insn *y = made.v + args[k] - 1;
            const Param *p = callee->params + k;
            if (q->param_reg[k] >= 0) remake_typed(y, p->ty, reg_arg(first + q->param_reg[k]), y->a[1]);
            else remake(y, O_ST, p->ty, 0, 0, slot_arg(p->off - base, 1), y->a[1]);
        }
        code = ANEW(Insn, n); to = ANEW(int, n + 1);
        unpack(q, code);
        k = made.n;
        for (j = 0; j < n; j++) {
            Insn y = code[j];
            int r;
            to[j] = made.n;
            for (r = 0; r < y.nargs; r++) {
                if (y.a[r].kind == 'r') y.a[r].v += first;
                else if (y.a[r].kind == 'L') y.a[r].v -= base;
            }
            if (y.op == O_RET) {
                if (!VOIDISH(x->ty)) {
                    Arg value = y.nargs ? y.a[0] : num_arg(0);
                    if (is_num(&value, 0) && IS_FLOAT(x->ty)) value = float_arg(0);
                    remake_typed(&y, x->ty, x->a[0], value);
                    PUSH(made) = y;
                }
                if (j == n - 1) continue;
                y.op = O_JMP; y.nargs = 0; y.goal = n;
            }
            PUSH(made) = y;
        }
        to[n] = made.n;
        for (; k < made.n; k++) if (IS_JUMP(made.v[k].op)) made.v[k].goal = NEW_GOAL(to[made.v[k].goal]);
        budget -= n;
        changed = 1;
    }
    finish();
    free(areas.v);
    release(was);
    return changed;
}

/* ---- before the code is written */

/* With a copyable stack a suspended call runs again: its result must not overwrite a register before the call is known
   to have finished. */
static void split_results(void)
{
    Mark was = mark();
    int i, whole = new_reg(), real = new_reg();
    begin();
    for (i = 0; i < body.n; i++) {
        Insn x = body.v[i];
        int d = x.op == O_CALL ? def_of(&x) : NONE, is_float = IS_FLOAT(x.ty);
        Arg to = x.a[0], temp = reg_arg(is_float ? real : whole);
        moved[i] = made.n;
        if (d >= 0) x.a[0] = temp;
        PUSH(made) = x;
        if (d < 0) continue;
        remake(&x, O_MOV, is_float ? T_F64 : T_I64, 0, 0, to, temp);
        PUSH(made) = x;
    }
    finish();
    release(was);
}

/* Which registers only ever hold floats, after a register that the compiler uses for both kinds is split where a float
   lives inside one block; -> by register: 1 for a float, 2 for anything else, 3 for both */
static char *float_locals(const Func *f)
{
    int *name, *last, *split, i, j, k, n, d, u[3];
    char *kinds;
    split_blocks();
    liveness();
    n = w->nregs + 1;
    name = ANEW(int, n); last = ANEW(int, n); split = ANEW(int, n);
    for (k = 0; k < nob; k++) {
        for (i = ob[k].from; i < ob[k].to; i++) if ((d = def_of(body.v + i)) >= 0) { last[d] = i; name[d] = 0; }
        for (i = ob[k].from; i < ob[k].to; i++) {
            Insn *x = body.v + i;
            d = def_of(x);
            for (n = uses_of(x, u), j = 0; j < n; j++) {
                int r = x->a[u[j]].v;
                if (last[r] >= ob[k].from && name[r]) x->a[u[j]].v = name[r] - 1;
            }
            if (d < 0) continue;
            name[d] = 0;
            if (d >= w->norig || !float_result(x) || (last[d] == i && HAS(OUT(k), bit[d]))) continue;
            if (!split[d]) split[d] = new_reg() + 1;
            name[d] = split[d];
            x->a[0].v = name[d] - 1;
        }
    }
    kinds = ANEW(char, w->nregs + 1);
    for (k = 0; k < f->nparams; k++) if (w->param_reg[k] >= 0) kinds[w->param_reg[k]] |= IS_FLOAT(f->params[k].ty) ? 1 : 2;
    for (i = 0; i < body.n; i++) {
        const Insn *x = body.v + i;
        if ((d = def_of(x)) >= 0) kinds[d] |= float_result(x) ? 1 : 2;
        for (n = uses_of(x, u), j = 0; j < n; j++) kinds[x->a[u[j]].v] |= !x->a[u[j]].mem && float_operand(x) ? 1 : 2;
    }
    return kinds;
}

static void annotate(void)                      /* the ranges of the operands: a wrap that they make idle is not written */
{
    Entry *e;
    int i, j, k, n, u[3];
    split_blocks();
    e = solve();
    for (k = 0; k < nob; k++) {
        st_load(e && e[k].seen ? e + k : NULL);
        for (i = ob[k].from; i < ob[k].to; i++) {
            const Insn *x = body.v + i;
            Note *y = notes + i;
            for (n = uses_of(x, u), j = 0; j < n; j++) {
                int r = x->a[u[j]].v;
                if (st[r].kind != RANGE) continue;
                y->facts[y->nfacts].reg = r; y->facts[y->nfacts].lo = st[r].lo; y->facts[y->nfacts++].hi = st[r].hi;
            }
            step(x);
        }
    }
}

/* Registers that are never live at the same time become one: fewer wasm locals to declare, to compile and to save when
   a call is suspended. */
static uint64_t *clash;                         /* bit by bit: what may not share with the register */
static void meet(int k, const uint64_t *live)
{
    int i, j;
    for (i = 0; i < words; i++) {
        uint64_t v = live[i];
        clash[(size_t)k * words + i] |= v;
        for (j = i * 64; v; v >>= 1, j++) if (v & 1) ADD(clash + (size_t)j * words, k);
    }
}
static void share(const Func *f, const char *kinds)
{
    int *copy, *group, *name, count[2] = { 0, 0 }, i, j, k, n, d, u[3];
    uint64_t *rest, *members[2];
    split_blocks();
    liveness();
    for (k = 0; k < f->nparams; k++) if (w->param_reg[k] >= 0) number_of(w->param_reg[k]);
    copy = ANEW(int, w->nregs + 1); group = ANEW(int, w->nregs + 1); name = ANEW(int, w->nregs + 1);
    rest = ANEW(uint64_t, words + 1);
    clash = ANEW(uint64_t, (size_t)nnames * words);
    for (k = 0; k < nob; k++) {
        uint64_t *live = OUT(k);
        for (i = ob[k].to - 1; i >= ob[k].from; i--) {
            const Insn *x = body.v + i;
            n = uses_of(x, u);
            if ((d = def_of(x)) >= 0) {
                CLEAR(live, bit[d]);
                memcpy(rest, live, words * sizeof *rest);
                if (x->op == O_MOV && x->a[1].kind == 'r') {
                    int from = x->a[1].v;
                    CLEAR(rest, bit[from]);
                    if (!copy[d]) copy[d] = from + 1;
                    if (!copy[from]) copy[from] = d + 1;
                }
                if (x->op == O_CALL) for (j = 0; j < n; j++) ADD(rest, bit[x->a[u[j]].v]);     /* it may run again after a suspension */
                CLEAR(rest, bit[d]);
                meet(bit[d], rest);
            }
            for (j = 0; j < n; j++) ADD(live, bit[x->a[u[j]].v]);
        }
        if (k) continue;                        /* all of this is written at the entry */
        for (j = 0; j < f->nparams; j++) if (w->param_reg[j] >= 0) ADD(live, bit[w->param_reg[j]]);
        for (i = 0; i < nnames; i++) if (HAS(live, i)) { memcpy(rest, live, words * sizeof *rest); CLEAR(rest, i); meet(i, rest); }
    }
    members[0] = ANEW(uint64_t, (size_t)nnames * words); members[1] = ANEW(uint64_t, (size_t)nnames * words);
    for (i = 0; i < nnames; i++) {
        int r = names[i], is_float = kinds[r] == 1, c = NONE;
        const uint64_t *no = clash + (size_t)i * words;
        if (copy[r] && group[copy[r] - 1] && (kinds[copy[r] - 1] == 1) == is_float) {
            c = group[copy[r] - 1] - 1;
            for (j = 0; j < words && !(members[is_float][(size_t)c * words + j] & no[j]); j++) {}
            if (j < words) c = NONE;
        }
        if (c < 0)
            for (c = 0; c < count[is_float]; c++) {
                for (j = 0; j < words && !(members[is_float][(size_t)c * words + j] & no[j]); j++) {}
                if (j == words) break;
            }
        if (c == count[is_float]) count[is_float]++;
        ADD(members[is_float] + (size_t)c * words, i);
        group[r] = c + 1;
    }
    for (i = 0; i < nnames; i++) name[names[i]] = group[names[i]] - 1 + (kinds[names[i]] == 1 ? count[0] : 0);
    begin();
    for (i = 0; i < body.n; i++) {
        Insn x = body.v[i];
        Note y = notes[i];
        moved[i] = made.n;
        for (j = 0; j < x.nargs; j++) if (x.a[j].kind == 'r') x.a[j].v = name[x.a[j].v];
        if (x.op == O_MOV && x.a[1].kind == 'r' && x.a[0].v == x.a[1].v) continue;
        if (x.op == O_CALL && VOIDISH(x.ty)) x.a[0].kind = 0;   /* not written: no wasm local for it */
        for (j = 0; j < y.nfacts; j++) y.facts[j].reg = name[y.facts[j].reg];
        notes[made.n] = y;
        PUSH(made) = x;
    }
    finish();
    for (k = 0; k < f->nparams; k++) if (w->param_reg[k] >= 0) w->param_reg[k] = name[w->param_reg[k]];
    g.first_float = count[0];
    w->nregs = count[0] + count[1];
}

static void last_uses(void)                     /* marks the last read of every register; the previous result is read first */
{
    static const uint8_t flip[] = { O_EQ, O_NE, O_GT, O_GE, O_LT, O_LE, O_UGT, O_UGE, O_ULT, O_ULE };
    int i, j, k, n, d, u[3];
    split_blocks();
    liveness();
    for (k = 0; k < nob; k++) {
        uint64_t *live = OUT(k);
        for (i = ob[k].to - 1; i >= ob[k].from; i--) {
            Insn *x = body.v + i;
            int r[3], o = x->op;
            if ((d = def_of(x)) >= 0) CLEAR(live, bit[d]);
            for (n = uses_of(x, u), j = 0; j < n; j++) r[j] = x->a[u[j]].v;
            for (j = 0; j < n; j++) if (!HAS(live, bit[r[j]]) && !(n == 2 && r[0] == r[1])) notes[i].last[notes[i].nlast++] = r[j];
            if ((o == O_ADD || o == O_MUL || o == O_AND || o == O_OR || o == O_XOR || is_compare(o)) && !IS_FLOAT(x->ty) && i > ob[k].from
                && x->a[2].kind == 'r' && def_of(x - 1) == (int)x->a[2].v && !(x->a[1].kind == 'r' && x->a[1].v == x->a[2].v)) {
                Arg a = x->a[1];
                x->a[1] = x->a[2]; x->a[2] = a;
                if (is_compare(o)) x->op = flip[o - O_EQ];
            }
            for (j = 0; j < n; j++) ADD(live, bit[r[j]]);
        }
    }
}

/* ---- driver */

static void clean(const Func *f)
{
    int k, changed;
    for (k = 0; k < 4; k++) {
        changed = rewrite();
        copies();
        changed |= frame_refs(f);
        changed |= split_copies(f);
        if (changed) promote(f);
        if (!dead() && !changed) break;
    }
}

static int may_optimize(void)                   /* not with setjmp, a variable length array or alloca */
{
    int i;
    for (i = 0; i < body.n; i++) {
        const Insn *x = body.v + i;
        if (uses_vla(x) || is_alloca(x) || !x->op || (is_direct(x) && !func_at(x->a[1].v) && cabi_at(x->a[1].v)
            && one_of(cabi_at(x->a[1].v)->name, setjmp_names))) return 0;
    }
    return 1;
}

static int by_number(const void *a, const void *b) { return *(const int *)a - *(const int *)b; }
static int *place;                              /* function -> its place in the order of addresses */
static void begin_function(int n)               /* body has been read: registers instead of the slots, then the first cleaning */
{
    const Func *f = m.funcs.v + n;
    int i, k;
    for (i = 0; i < body.n; i++) body.v[i].goal = IS_JUMP(body.v[i].op) ? jump_index(body.v + i) : NONE;
    w->norig = w->nregs = max_reg + 1;
    w->frame = f->frame; w->extent = f->need;
    w->param_reg = xmalloc(f->nparams * sizeof(int));
    for (k = 0; k < f->nparams; k++) w->param_reg[k] = NONE;
    promote(f);
    clean(f);
    for (i = 0; i < body.n; i++) {
        const Func *callee = is_direct(body.v + i) ? func_at(body.v[i].a[1].v) : NULL;
        if (callee) PUSH(w->callees) = place[callee - m.funcs.v];
    }
    if (w->callees.n) qsort(w->callees.v, w->callees.n, sizeof(int), by_number);
    pack(f);
}
static void optimize(void)
{
    typedef struct { int func, left; } Visit;   /* left: callees to look at, NONE at the first visit */
    ARRAY(Visit) stack = { 0 };
    int i, k;
    opts = check(calloc(m.funcs.n + 1, sizeof *opts));
    place = xmalloc(m.funcs.n * sizeof(int));
    for (i = 0; i < m.funcs.n; i++) place[m.by_addr[i]] = i;
    for (i = 0; i < m.funcs.n; i++) {
        g.f = m.funcs.v + i;
        w = opts + i;
        locals_to = &w->locals;
        load_body(g.f);
        locals_to = NULL;
        if ((w->on = may_optimize())) begin_function(i);
    }
    /* callees first; a cycle of calls is entered where it is met first */
    for (i = 0; i < m.funcs.n; i++) {
        Visit first;
        if (!opts[i].on) continue;
        first.func = i; first.left = NONE;
        PUSH(stack) = first;
        while (stack.n) {
            Visit *x = stack.v + stack.n - 1;
            w = opts + x->func;
            if (x->left < 0) {
                if (w->state) { stack.n--; continue; }
                w->state = 1;
                x->left = w->callees.n;
            }
            for (k = NONE; x->left > 0; x->left--) {
                k = m.by_addr[w->callees.v[x->left - 1]];
                if (opts[k].on && !opts[k].state) break;
            }
            if (x->left > 0) {
                first.func = k; first.left = NONE;
                PUSH(stack) = first;
                continue;
            }
            g.f = m.funcs.v + x->func;
            load_body(g.f);
            if (inline_calls(g.f)) {
                promote(g.f);
                clean(g.f);
                pack(g.f);
            }
            w->state = 2;
            stack.n--;
        }
    }
    free(stack.v);
    free(place);
}

static void prepare(const Func *f)              /* body has been read and is about to be written as wasm */
{
    Mark was;
    char *kinds;
    int k;
    if (m.copy_stack) split_results();
    notes = ANEW(Note, body.n + 1);
    was = mark();
    kinds = float_locals(f);
    annotate();
    share(f, kinds);
    last_uses();
    release(was);
    g.need = w->frame;
    for (k = 0; k < f->nparams; k++) if (w->param_reg[k] < 0 && -f->params[k].off > g.need) g.need = -f->params[k].off;
    for (k = 0; k < w->locals.n; k++) {
        const Local *x = w->locals.v + k;
        int need = x->off < 0 ? -x->off : x->off + x->size;
        if (need > g.need) g.need = need;
    }
}
