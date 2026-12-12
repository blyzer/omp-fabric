#include "quickjs.h"

JSValue fg_undefined(void) { return JS_UNDEFINED; }

JSValue fg_null(void) { return JS_NULL; }

int fg_is_exception(JSValue v) { return JS_IsException(v) ? 1 : 0; }

int fg_is_undefined(JSValue v) { return JS_IsUndefined(v) ? 1 : 0; }

int fg_is_string(JSValue v) { return JS_IsString(v) ? 1 : 0; }

int fg_is_promise(JSValue v) { return JS_IsPromise(v) ? 1 : 0; }

JSValue fg_float64(JSContext *ctx, double value) { return JS_NewFloat64(ctx, value); }
