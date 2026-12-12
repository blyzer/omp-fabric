//! WASM ABI between omp-fabric's JavaScript host and a QuickJS-NG runtime.
//!
//! QuickJS-NG stays C. This crate owns the session table, the promise bridge,
//! interrupt checks, and the eval/job pump. The host supplies clock, print,
//! synchronous fabric helpers, and asynchronous host-call completion.

use std::alloc::{Layout, alloc, dealloc};
use std::cell::RefCell;
use std::ffi::{CString, c_char, c_void};
use std::ptr::NonNull;

const STATE_PENDING: i32 = 0;
const STATE_OK: i32 = 1;
const STATE_ERR: i32 = 2;
const KIND_UNDEFINED: i32 = 0;
const KIND_JSON: i32 = 1;
const KIND_TEXT: i32 = 2;
const MAX_JOBS: u32 = 200_000;
const STACK_BYTES: usize = 256 * 1024;

#[repr(C)]
struct JsRuntime {
    _private: [u8; 0],
}

#[repr(C)]
struct JsContext {
    _private: [u8; 0],
}

type JsCFunction = unsafe extern "C" fn(*mut JsContext, u64, i32, *mut u64) -> u64;
type InterruptFn = unsafe extern "C" fn(*mut JsContext, *mut c_void) -> i32;

unsafe extern "C" {
    fn fg_undefined() -> u64;
    fn fg_is_exception(value: u64) -> i32;
    fn fg_is_undefined(value: u64) -> i32;
    fn fg_is_string(value: u64) -> i32;
    fn fg_is_promise(value: u64) -> i32;
    fn fg_float64(ctx: *mut JsContext, value: f64) -> u64;

    fn JS_NewRuntime() -> *mut JsRuntime;
    fn JS_FreeRuntime(rt: *mut JsRuntime);
    fn JS_NewContext(rt: *mut JsRuntime) -> *mut JsContext;
    fn JS_FreeContext(ctx: *mut JsContext);
    fn JS_GetRuntime(ctx: *mut JsContext) -> *mut JsRuntime;
    fn JS_SetMemoryLimit(rt: *mut JsRuntime, limit: usize);
    fn JS_SetMaxStackSize(rt: *mut JsRuntime, stack_size: usize);
    fn JS_SetRuntimeOpaque(rt: *mut JsRuntime, opaque: *mut c_void);
    fn JS_GetRuntimeOpaque(rt: *mut JsRuntime) -> *mut c_void;
    fn JS_SetInterruptHandler(rt: *mut JsRuntime, cb: Option<InterruptFn>, opaque: *mut c_void);
    fn JS_FreeValue(ctx: *mut JsContext, value: u64);
    fn JS_GetException(ctx: *mut JsContext) -> u64;
    fn JS_Throw(ctx: *mut JsContext, obj: u64) -> u64;
    fn JS_NewError(ctx: *mut JsContext) -> u64;
    fn JS_NewStringLen(ctx: *mut JsContext, str: *const c_char, len: usize) -> u64;
    fn JS_ToCStringLen2(ctx: *mut JsContext, plen: *mut usize, val: u64, cesu8: i32) -> *const c_char;
    fn JS_FreeCString(ctx: *mut JsContext, ptr: *const c_char);
    fn JS_GetGlobalObject(ctx: *mut JsContext) -> u64;
    fn JS_GetPropertyStr(ctx: *mut JsContext, this_obj: u64, prop: *const c_char) -> u64;
    fn JS_SetPropertyStr(ctx: *mut JsContext, this_obj: u64, prop: *const c_char, val: u64) -> i32;
    fn JS_NewCFunction2(
        ctx: *mut JsContext,
        func: JsCFunction,
        name: *const c_char,
        length: i32,
        cproto: i32,
        magic: i32,
    ) -> u64;
    fn JS_Eval(
        ctx: *mut JsContext,
        input: *const c_char,
        input_len: usize,
        filename: *const c_char,
        eval_flags: i32,
    ) -> u64;
    fn JS_Call(ctx: *mut JsContext, func: u64, this_obj: u64, argc: i32, argv: *mut u64) -> u64;
    fn JS_CallConstructor(ctx: *mut JsContext, func: u64, argc: i32, argv: *mut u64) -> u64;
    fn JS_ParseJSON(
        ctx: *mut JsContext,
        buf: *const c_char,
        buf_len: usize,
        filename: *const c_char,
    ) -> u64;
    fn JS_JSONStringify(ctx: *mut JsContext, obj: u64, replacer: u64, space: u64) -> u64;
    fn JS_ExecutePendingJob(rt: *mut JsRuntime, pctx: *mut *mut JsContext) -> i32;
    fn JS_NewPromiseCapability(ctx: *mut JsContext, resolving_funcs: *mut u64) -> u64;
    fn JS_PromiseState(ctx: *mut JsContext, promise: u64) -> i32;
    fn JS_PromiseResult(ctx: *mut JsContext, promise: u64) -> u64;
    fn JS_PromiseMarkAsHandled(ctx: *mut JsContext, promise: u64);
}

#[link(wasm_import_module = "env")]
unsafe extern "C" {
    fn fg_host_call(
        session: u32,
        promise_id: u32,
        ref_ptr: *const u8,
        ref_len: usize,
        args_ptr: *const u8,
        args_len: usize,
    );
    fn fg_host_sync(
        session: u32,
        op_ptr: *const u8,
        op_len: usize,
        arg_ptr: *const u8,
        arg_len: usize,
        out_ptr: *mut u8,
        out_cap: usize,
    ) -> i32;
    fn fg_host_print(session: u32, ptr: *const u8, len: usize);
    fn fg_should_interrupt(session: u32) -> i32;
    fn fg_host_now_us() -> f64;
}

struct Resolvers {
    resolve: u64,
    reject: u64,
}

struct Session {
    id: u32,
    rt: *mut JsRuntime,
    ctx: *mut JsContext,
    promises: Vec<Option<Resolvers>>,
    gate_resolve: u64,
    gate_reject: u64,
    gate_live: bool,
    top: u64,
    top_live: bool,
    state: i32,
    kind: i32,
    result: Vec<u8>,
}

struct Slots {
    items: Vec<Option<NonNull<Session>>>,
}

thread_local! {
    static SLOTS: RefCell<Slots> = RefCell::new(Slots { items: vec![None] });
}

fn insert_session(ptr: *mut Session) -> u32 {
    SLOTS.with(|slots| {
        let mut slots = slots.borrow_mut();
        let pointer = NonNull::new(ptr).expect("session pointer");
        if let Some((index, slot)) = slots
            .items
            .iter_mut()
            .enumerate()
            .skip(1)
            .find(|(_, slot)| slot.is_none())
        {
            *slot = Some(pointer);
            return index as u32;
        }
        slots.items.push(Some(pointer));
        (slots.items.len() - 1) as u32
    })
}

fn raw_session(id: u32) -> *mut Session {
    SLOTS.with(|slots| {
        slots
            .borrow()
            .items
            .get(id as usize)
            .and_then(|slot| *slot)
            .map(|ptr| ptr.as_ptr())
            .unwrap_or(std::ptr::null_mut())
    })
}

fn take_session(id: u32) -> *mut Session {
    SLOTS.with(|slots| {
        let mut slots = slots.borrow_mut();
        let Some(slot) = slots.items.get_mut(id as usize) else {
            return std::ptr::null_mut();
        };
        slot.take().map(|ptr| ptr.as_ptr()).unwrap_or(std::ptr::null_mut())
    })
}

unsafe fn session_of(ctx: *mut JsContext) -> *mut Session {
    JS_GetRuntimeOpaque(JS_GetRuntime(ctx)) as *mut Session
}

unsafe fn clear_exception(ctx: *mut JsContext) {
    let exception = JS_GetException(ctx);
    JS_FreeValue(ctx, exception);
}

unsafe fn js_to_string(ctx: *mut JsContext, value: u64) -> String {
    let mut len = 0usize;
    let ptr = JS_ToCStringLen2(ctx, &mut len, value, 0);
    if ptr.is_null() {
        clear_exception(ctx);
        return String::new();
    }
    let bytes = std::slice::from_raw_parts(ptr as *const u8, len);
    let text = String::from_utf8_lossy(bytes).into_owned();
    JS_FreeCString(ctx, ptr);
    text
}

unsafe fn describe(ctx: *mut JsContext, value: u64) -> String {
    if fg_is_exception(value) != 0 {
        return "unknown exception".to_string();
    }
    let message = js_to_string(ctx, value);
    let stack_value = JS_GetPropertyStr(ctx, value, c"stack".as_ptr());
    let stack = if fg_is_string(stack_value) != 0 {
        js_to_string(ctx, stack_value)
    } else {
        String::new()
    };
    JS_FreeValue(ctx, stack_value);
    if stack.is_empty() {
        return if message.is_empty() { "Error".to_string() } else { message };
    }
    if message.is_empty() || stack.contains(&message) {
        return stack;
    }
    let mut text = message;
    if !text.ends_with('\n') {
        text.push('\n');
    }
    text.push_str(&stack);
    text
}

unsafe fn take_exception_text(ctx: *mut JsContext) -> String {
    let exception = JS_GetException(ctx);
    let text = describe(ctx, exception);
    JS_FreeValue(ctx, exception);
    text
}

unsafe fn set_error(session: *mut Session, text: &str) {
    (*session).state = STATE_ERR;
    (*session).kind = KIND_TEXT;
    (*session).result = text.as_bytes().to_vec();
}

unsafe fn call_discard(ctx: *mut JsContext, func: u64, arg: u64) {
    let this = fg_undefined();
    let mut argv = [arg];
    let ret = JS_Call(ctx, func, this, 1, argv.as_mut_ptr());
    if fg_is_exception(ret) != 0 {
        clear_exception(ctx);
    }
    JS_FreeValue(ctx, ret);
}

unsafe fn make_error(ctx: *mut JsContext, message: &str) -> u64 {
    let global = JS_GetGlobalObject(ctx);
    let ctor = JS_GetPropertyStr(ctx, global, c"Error".as_ptr());
    JS_FreeValue(ctx, global);
    let msg = JS_NewStringLen(ctx, message.as_ptr() as *const c_char, message.len());
    if fg_is_exception(ctor) != 0 || fg_is_exception(msg) != 0 {
        clear_exception(ctx);
        JS_FreeValue(ctx, ctor);
        JS_FreeValue(ctx, msg);
        return JS_NewError(ctx);
    }
    let mut argv = [msg];
    let err = JS_CallConstructor(ctx, ctor, 1, argv.as_mut_ptr());
    JS_FreeValue(ctx, msg);
    JS_FreeValue(ctx, ctor);
    if fg_is_exception(err) != 0 {
        clear_exception(ctx);
        JS_FreeValue(ctx, err);
        return JS_NewError(ctx);
    }
    err
}

unsafe fn thrown(ctx: *mut JsContext, message: &str) -> u64 {
    let err = make_error(ctx, message);
    JS_Throw(ctx, err)
}

unsafe fn parse_json(ctx: *mut JsContext, bytes: &[u8]) -> u64 {
    let mut buf = Vec::with_capacity(bytes.len() + 1);
    buf.extend_from_slice(bytes);
    buf.push(0);
    JS_ParseJSON(ctx, buf.as_ptr() as *const c_char, bytes.len(), c"<json>".as_ptr())
}

unsafe fn capture_success(session: *mut Session, value: u64) {
    let ctx = (*session).ctx;
    if fg_is_undefined(value) != 0 {
        (*session).state = STATE_OK;
        (*session).kind = KIND_UNDEFINED;
        (*session).result.clear();
        JS_FreeValue(ctx, value);
        return;
    }
    let undef = fg_undefined();
    let json = JS_JSONStringify(ctx, value, undef, undef);
    JS_FreeValue(ctx, value);
    if fg_is_exception(json) != 0 {
        let text = take_exception_text(ctx);
        JS_FreeValue(ctx, json);
        set_error(session, &text);
        return;
    }
    if fg_is_undefined(json) != 0 {
        JS_FreeValue(ctx, json);
        (*session).state = STATE_OK;
        (*session).kind = KIND_UNDEFINED;
        (*session).result.clear();
        return;
    }
    let text = js_to_string(ctx, json);
    JS_FreeValue(ctx, json);
    (*session).state = STATE_OK;
    (*session).kind = KIND_JSON;
    (*session).result = text.into_bytes();
}

unsafe fn reset_eval(session: *mut Session) {
    let ctx = (*session).ctx;
    if (*session).top_live {
        JS_FreeValue(ctx, (*session).top);
        (*session).top_live = false;
    }
    (*session).state = STATE_PENDING;
    (*session).kind = KIND_UNDEFINED;
    (*session).result.clear();
}

unsafe fn drain(session: *mut Session) -> bool {
    let rt = (*session).rt;
    let id = (*session).id;
    let mut steps = 0u32;
    while steps < MAX_JOBS {
        if fg_should_interrupt(id) != 0 {
            return false;
        }
        let mut ctx = std::ptr::null_mut();
        let ran = JS_ExecutePendingJob(rt, &mut ctx);
        if ran == 0 {
            return true;
        }
        steps += 1;
    }
    false
}

unsafe fn poll_session(session: *mut Session) -> i32 {
    if (*session).state != STATE_PENDING {
        return (*session).state;
    }
    if !drain(session) && (*session).state == STATE_PENDING {
        set_error(session, "interrupted");
        return (*session).state;
    }
    if (*session).state != STATE_PENDING {
        return (*session).state;
    }
    if !(*session).top_live {
        set_error(session, "guest produced no result");
        return (*session).state;
    }
    let ctx = (*session).ctx;
    let top = (*session).top;
    let state = JS_PromiseState(ctx, top);
    if state == 0 {
        return STATE_PENDING;
    }
    JS_PromiseMarkAsHandled(ctx, top);
    let result = JS_PromiseResult(ctx, top);
    JS_FreeValue(ctx, top);
    (*session).top_live = false;
    if state == 2 {
        let text = describe(ctx, result);
        JS_FreeValue(ctx, result);
        set_error(session, &text);
    } else if state < 0 {
        JS_FreeValue(ctx, result);
        set_error(session, "guest result was not a promise");
    } else {
        capture_success(session, result);
    }
    (*session).state
}

unsafe fn eval_session(session: *mut Session, source: &[u8], filename: &[u8]) -> i32 {
    reset_eval(session);
    let ctx = (*session).ctx;
    let mut src = Vec::with_capacity(source.len() + 1);
    src.extend_from_slice(source);
    src.push(0);
    let file = CString::new(filename.to_vec()).unwrap_or_else(|_| c"eval.js".into());
    let value = JS_Eval(
        ctx,
        src.as_ptr() as *const c_char,
        source.len(),
        file.as_ptr(),
        0,
    );
    if fg_is_exception(value) != 0 {
        let text = take_exception_text(ctx);
        JS_FreeValue(ctx, value);
        set_error(session, &text);
        return (*session).state;
    }
    if fg_is_promise(value) != 0 {
        (*session).top = value;
        (*session).top_live = true;
        (*session).state = STATE_PENDING;
        return STATE_PENDING;
    }
    capture_success(session, value);
    (*session).state
}

unsafe fn stringify_args(ctx: *mut JsContext, value: u64) -> Result<String, String> {
    if fg_is_undefined(value) != 0 {
        return Ok("{}".to_string());
    }
    let undef = fg_undefined();
    let json = JS_JSONStringify(ctx, value, undef, undef);
    if fg_is_exception(json) != 0 {
        let text = take_exception_text(ctx);
        JS_FreeValue(ctx, json);
        return Err(if text.is_empty() { "host arguments are not JSON".to_string() } else { text });
    }
    if fg_is_undefined(json) != 0 {
        JS_FreeValue(ctx, json);
        return Ok("{}".to_string());
    }
    let text = js_to_string(ctx, json);
    JS_FreeValue(ctx, json);
    Ok(text)
}

unsafe fn print_arg(ctx: *mut JsContext, value: u64) -> String {
    if fg_is_undefined(value) != 0 {
        return "undefined".to_string();
    }
    if fg_is_string(value) != 0 {
        return js_to_string(ctx, value);
    }
    let undef = fg_undefined();
    let json = JS_JSONStringify(ctx, value, undef, undef);
    if fg_is_exception(json) != 0 {
        clear_exception(ctx);
        JS_FreeValue(ctx, json);
        return js_to_string(ctx, value);
    }
    if fg_is_undefined(json) != 0 {
        JS_FreeValue(ctx, json);
        return js_to_string(ctx, value);
    }
    let text = js_to_string(ctx, json);
    JS_FreeValue(ctx, json);
    text
}

unsafe extern "C" fn on_interrupt(ctx: *mut JsContext, _opaque: *mut c_void) -> i32 {
    let session = session_of(ctx);
    if session.is_null() {
        return 1;
    }
    fg_should_interrupt((*session).id)
}

unsafe extern "C" fn host_call(ctx: *mut JsContext, _this: u64, argc: i32, argv: *mut u64) -> u64 {
    let session = session_of(ctx);
    if session.is_null() {
        return thrown(ctx, "fabric guest session is gone");
    }
    let reference = if argc >= 1 { js_to_string(ctx, *argv) } else { String::new() };
    let args_json = if argc >= 2 {
        match stringify_args(ctx, *argv.add(1)) {
            Ok(json) => json,
            Err(text) => return thrown(ctx, &text),
        }
    } else {
        "{}".to_string()
    };
    let mut funcs = [fg_undefined(), fg_undefined()];
    let promise = JS_NewPromiseCapability(ctx, funcs.as_mut_ptr());
    if fg_is_exception(promise) != 0 {
        clear_exception(ctx);
        return promise;
    }
    let promise_id = {
        let promises = &mut (*session).promises;
        let promise_id = promises.len() as u32;
        promises.push(Some(Resolvers { resolve: funcs[0], reject: funcs[1] }));
        promise_id
    };
    let session_id = (*session).id;
    fg_host_call(
        session_id,
        promise_id,
        reference.as_ptr(),
        reference.len(),
        args_json.as_ptr(),
        args_json.len(),
    );
    promise
}

unsafe fn read_sync(session_id: u32, op: &[u8], arg: &[u8]) -> Vec<u8> {
    let mut cap = 8 * 1024;
    loop {
        let mut buf = vec![0u8; cap];
        let wrote = fg_host_sync(
            session_id,
            op.as_ptr(),
            op.len(),
            arg.as_ptr(),
            arg.len(),
            buf.as_mut_ptr(),
            cap,
        );
        if wrote >= 0 {
            buf.truncate(wrote as usize);
            return buf;
        }
        let need = (-wrote) as usize;
        if need > cap && need <= 32 * 1024 * 1024 {
            cap = need;
        } else if cap < 32 * 1024 * 1024 {
            cap = cap.saturating_mul(2);
        } else {
            return Vec::new();
        }
    }
}

unsafe extern "C" fn host_sync(ctx: *mut JsContext, _this: u64, argc: i32, argv: *mut u64) -> u64 {
    let session = session_of(ctx);
    if session.is_null() {
        return JS_NewStringLen(ctx, c"".as_ptr(), 0);
    }
    let op = if argc >= 1 { js_to_string(ctx, *argv) } else { String::new() };
    let arg = if argc >= 2 { js_to_string(ctx, *argv.add(1)) } else { String::new() };
    let bytes = read_sync((*session).id, op.as_bytes(), arg.as_bytes());
    JS_NewStringLen(ctx, bytes.as_ptr() as *const c_char, bytes.len())
}

unsafe extern "C" fn host_print(ctx: *mut JsContext, _this: u64, argc: i32, argv: *mut u64) -> u64 {
    let session = session_of(ctx);
    if session.is_null() {
        return fg_undefined();
    }
    let mut line = String::new();
    let count = argc.max(0) as usize;
    for index in 0..count {
        if index > 0 {
            line.push(' ');
        }
        line.push_str(&print_arg(ctx, *argv.add(index)));
    }
    fg_host_print((*session).id, line.as_ptr(), line.len());
    fg_undefined()
}

unsafe fn install_functions(session: *mut Session) {
    let ctx = (*session).ctx;
    let global = JS_GetGlobalObject(ctx);
    let host = JS_NewCFunction2(ctx, host_call, c"__fabricHostCall".as_ptr(), 2, 0, 0);
    JS_SetPropertyStr(ctx, global, c"__fabricHostCall".as_ptr(), host);
    let sync = JS_NewCFunction2(ctx, host_sync, c"__fabricSync".as_ptr(), 2, 0, 0);
    JS_SetPropertyStr(ctx, global, c"__fabricSync".as_ptr(), sync);
    let print = JS_NewCFunction2(ctx, host_print, c"print".as_ptr(), 1, 0, 0);
    JS_SetPropertyStr(ctx, global, c"print".as_ptr(), print);
    JS_FreeValue(ctx, global);
}

unsafe fn free_js(session: *mut Session) {
    let ctx = (*session).ctx;
    for slot in (*session).promises.iter_mut() {
        if let Some(resolvers) = slot.take() {
            JS_FreeValue(ctx, resolvers.resolve);
            JS_FreeValue(ctx, resolvers.reject);
        }
    }
    if (*session).gate_live {
        JS_FreeValue(ctx, (*session).gate_resolve);
        JS_FreeValue(ctx, (*session).gate_reject);
        (*session).gate_live = false;
    }
    if (*session).top_live {
        JS_FreeValue(ctx, (*session).top);
        (*session).top_live = false;
    }
}

unsafe fn bytes<'a>(ptr: *const u8, len: usize) -> &'a [u8] {
    if len == 0 || ptr.is_null() {
        &[]
    } else {
        std::slice::from_raw_parts(ptr, len)
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn fg_alloc(len: usize) -> *mut u8 {
    let size = len.max(1);
    let layout = Layout::from_size_align(size, 1).unwrap();
    unsafe { alloc(layout) }
}

#[unsafe(no_mangle)]
pub extern "C" fn fg_dealloc(ptr: *mut u8, len: usize) {
    if ptr.is_null() {
        return;
    }
    let size = len.max(1);
    let layout = Layout::from_size_align(size, 1).unwrap();
    unsafe { dealloc(ptr, layout) }
}

#[unsafe(no_mangle)]
pub extern "C" fn fg_session_new(memory_limit: u32) -> u32 {
    unsafe {
        let rt = JS_NewRuntime();
        if rt.is_null() {
            return 0;
        }
        let ctx = JS_NewContext(rt);
        if ctx.is_null() {
            JS_FreeRuntime(rt);
            return 0;
        }
        JS_SetMemoryLimit(rt, memory_limit as usize);
        JS_SetMaxStackSize(rt, STACK_BYTES);
        let session = Box::new(Session {
            id: 0,
            rt,
            ctx,
            promises: Vec::new(),
            gate_resolve: 0,
            gate_reject: 0,
            gate_live: false,
            top: 0,
            top_live: false,
            state: STATE_PENDING,
            kind: KIND_UNDEFINED,
            result: Vec::new(),
        });
        let ptr = Box::into_raw(session);
        let id = insert_session(ptr);
        (*ptr).id = id;
        JS_SetRuntimeOpaque(rt, ptr as *mut c_void);
        JS_SetInterruptHandler(rt, Some(on_interrupt), ptr as *mut c_void);
        install_functions(ptr);
        id
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn fg_session_free(id: u32) {
    unsafe {
        let session = take_session(id);
        if session.is_null() {
            return;
        }
        let rt = (*session).rt;
        let ctx = (*session).ctx;
        free_js(session);
        JS_SetInterruptHandler(rt, None, std::ptr::null_mut());
        JS_SetRuntimeOpaque(rt, std::ptr::null_mut());
        JS_FreeContext(ctx);
        JS_FreeRuntime(rt);
        drop(Box::from_raw(session));
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn fg_set_json(
    id: u32,
    name_ptr: *const u8,
    name_len: usize,
    json_ptr: *const u8,
    json_len: usize,
) -> i32 {
    unsafe {
        let session = raw_session(id);
        if session.is_null() {
            return -1;
        }
        let ctx = (*session).ctx;
        let name = match CString::new(bytes(name_ptr, name_len).to_vec()) {
            Ok(name) => name,
            Err(_) => {
                set_error(session, "guest global name is not a C string");
                return -1;
            }
        };
        let value = parse_json(ctx, bytes(json_ptr, json_len));
        if fg_is_exception(value) != 0 {
            let text = take_exception_text(ctx);
            JS_FreeValue(ctx, value);
            set_error(session, &text);
            return -1;
        }
        let global = JS_GetGlobalObject(ctx);
        JS_SetPropertyStr(ctx, global, name.as_ptr(), value);
        JS_FreeValue(ctx, global);
        0
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn fg_set_f64(id: u32, name_ptr: *const u8, name_len: usize, value: f64) -> i32 {
    unsafe {
        let session = raw_session(id);
        if session.is_null() {
            return -1;
        }
        let ctx = (*session).ctx;
        let name = match CString::new(bytes(name_ptr, name_len).to_vec()) {
            Ok(name) => name,
            Err(_) => return -1,
        };
        let number = fg_float64(ctx, value);
        let global = JS_GetGlobalObject(ctx);
        JS_SetPropertyStr(ctx, global, name.as_ptr(), number);
        JS_FreeValue(ctx, global);
        0
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn fg_install_gate(id: u32) -> i32 {
    unsafe {
        let session = raw_session(id);
        if session.is_null() {
            return -1;
        }
        let ctx = (*session).ctx;
        if (*session).gate_live {
            JS_FreeValue(ctx, (*session).gate_resolve);
            JS_FreeValue(ctx, (*session).gate_reject);
            (*session).gate_live = false;
        }
        let mut funcs = [fg_undefined(), fg_undefined()];
        let promise = JS_NewPromiseCapability(ctx, funcs.as_mut_ptr());
        if fg_is_exception(promise) != 0 {
            let text = take_exception_text(ctx);
            JS_FreeValue(ctx, promise);
            set_error(session, &text);
            return -1;
        }
        let global = JS_GetGlobalObject(ctx);
        JS_SetPropertyStr(ctx, global, c"__fabricExecutionGate".as_ptr(), promise);
        JS_FreeValue(ctx, global);
        (*session).gate_resolve = funcs[0];
        (*session).gate_reject = funcs[1];
        (*session).gate_live = true;
        0
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn fg_reject_gate(id: u32, ptr: *const u8, len: usize) {
    unsafe {
        let session = raw_session(id);
        if session.is_null() || !(*session).gate_live {
            return;
        }
        let ctx = (*session).ctx;
        (*session).gate_live = false;
        let reject = (*session).gate_reject;
        let resolve = (*session).gate_resolve;
        let message = String::from_utf8_lossy(bytes(ptr, len)).into_owned();
        let err = make_error(ctx, &message);
        call_discard(ctx, reject, err);
        JS_FreeValue(ctx, err);
        JS_FreeValue(ctx, reject);
        JS_FreeValue(ctx, resolve);
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn fg_eval(
    id: u32,
    ptr: *const u8,
    len: usize,
    file_ptr: *const u8,
    file_len: usize,
) -> i32 {
    unsafe {
        let session = raw_session(id);
        if session.is_null() {
            return STATE_ERR;
        }
        eval_session(session, bytes(ptr, len), bytes(file_ptr, file_len))
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn fg_poll(id: u32) -> i32 {
    unsafe {
        let session = raw_session(id);
        if session.is_null() {
            return STATE_ERR;
        }
        poll_session(session)
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn fg_result_kind(id: u32) -> i32 {
    unsafe {
        let session = raw_session(id);
        if session.is_null() { KIND_TEXT } else { (*session).kind }
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn fg_result_ptr(id: u32) -> *const u8 {
    unsafe {
        let session = raw_session(id);
        if session.is_null() || (*session).result.is_empty() {
            return std::ptr::null();
        }
        (*session).result.as_ptr()
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn fg_result_len(id: u32) -> usize {
    unsafe {
        let session = raw_session(id);
        if session.is_null() { 0 } else { (*session).result.len() }
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn fg_settle_host(
    id: u32,
    promise_id: u32,
    kind: i32,
    ptr: *const u8,
    len: usize,
    extra_ptr: *const u8,
    extra_len: usize,
) -> i32 {
    unsafe {
        let session = raw_session(id);
        if session.is_null() {
            return -1;
        }
        let ctx = (*session).ctx;
        let Some(index) = usize::try_from(promise_id).ok() else {
            return -1;
        };
        let Some(resolvers) = (*session).promises.get_mut(index).and_then(|slot| slot.take()) else {
            return 0;
        };
        let payload = bytes(ptr, len);
        match kind {
            0 => call_discard(ctx, resolvers.resolve, fg_undefined()),
            1 => {
                let value = parse_json(ctx, payload);
                if fg_is_exception(value) != 0 {
                    let text = take_exception_text(ctx);
                    JS_FreeValue(ctx, value);
                    let err = make_error(ctx, &text);
                    call_discard(ctx, resolvers.reject, err);
                    JS_FreeValue(ctx, err);
                } else {
                    call_discard(ctx, resolvers.resolve, value);
                    JS_FreeValue(ctx, value);
                }
            }
            2 | 3 => {
                let message = String::from_utf8_lossy(payload).into_owned();
                let err = make_error(ctx, &message);
                if kind == 3 {
                    let meta = parse_json(ctx, bytes(extra_ptr, extra_len));
                    if fg_is_exception(meta) != 0 {
                        clear_exception(ctx);
                        JS_FreeValue(ctx, meta);
                    } else {
                        JS_SetPropertyStr(ctx, err, c"__fabricBashExit".as_ptr(), meta);
                    }
                }
                call_discard(ctx, resolvers.reject, err);
                JS_FreeValue(ctx, err);
            }
            _ => {
                let err = make_error(ctx, "unknown host settlement");
                call_discard(ctx, resolvers.reject, err);
                JS_FreeValue(ctx, err);
            }
        }
        JS_FreeValue(ctx, resolvers.resolve);
        JS_FreeValue(ctx, resolvers.reject);
        0
    }
}

#[allow(dead_code)]
fn _clock_link_use() -> f64 {
    unsafe { fg_host_now_us() }
}
