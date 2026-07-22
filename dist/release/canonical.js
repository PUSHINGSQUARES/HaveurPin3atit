function fail(detail) {
    throw new TypeError(`Invalid canonical JSON value: ${detail}.`);
}
function encodeString(value) {
    for (let index = 0; index < value.length; index += 1) {
        const unit = value.charCodeAt(index);
        if (unit >= 0xd800 && unit <= 0xdbff) {
            const next = value.charCodeAt(index + 1);
            if (!(next >= 0xdc00 && next <= 0xdfff))
                fail("strings must contain valid Unicode scalar values");
            index += 1;
        }
        else if (unit >= 0xdc00 && unit <= 0xdfff) {
            fail("strings must contain valid Unicode scalar values");
        }
    }
    return JSON.stringify(value);
}
function encode(value, ancestors) {
    if (value === null)
        return "null";
    switch (typeof value) {
        case "boolean":
            return value ? "true" : "false";
        case "string":
            return encodeString(value);
        case "number":
            if (!Number.isFinite(value))
                fail("numbers must be finite");
            return JSON.stringify(value);
        case "undefined":
        case "bigint":
        case "function":
        case "symbol":
            return fail(`unsupported ${typeof value}`);
        case "object":
            break;
        default:
            return fail("unsupported value");
    }
    if (ancestors.has(value))
        fail("cyclic structure");
    ancestors.add(value);
    try {
        if (Array.isArray(value)) {
            for (let index = 0; index < value.length; index += 1) {
                if (!Object.hasOwn(value, index))
                    fail("sparse arrays are unsupported");
            }
            return `[${value.map((item) => encode(item, ancestors)).join(",")}]`;
        }
        const prototype = Object.getPrototypeOf(value);
        if (prototype !== Object.prototype && prototype !== null)
            fail("objects must be plain records");
        const keys = Object.keys(value);
        if (Reflect.ownKeys(value).length !== keys.length)
            fail("symbol and non-enumerable keys are unsupported");
        keys.sort();
        return `{${keys.map((key) => `${encodeString(key)}:${encode(value[key], ancestors)}`).join(",")}}`;
    }
    finally {
        ancestors.delete(value);
    }
}
export function canonicalJson(value) {
    return encode(value, new WeakSet());
}
//# sourceMappingURL=canonical.js.map