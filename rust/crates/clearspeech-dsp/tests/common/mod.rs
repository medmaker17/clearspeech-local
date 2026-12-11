#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use std::collections::BTreeMap;

#[derive(Debug, Clone)]
pub enum JsonVal {
    Null,
    Bool(bool),
    Num(f64),
    #[allow(dead_code)]
    Str(String),
    Arr(Vec<JsonVal>),
    Obj(BTreeMap<String, JsonVal>),
}

impl JsonVal {
    pub fn as_obj(&self) -> &BTreeMap<String, JsonVal> {
        match self {
            JsonVal::Obj(m) => m,
            _ => panic!("expected JSON object"),
        }
    }

    pub fn as_arr(&self) -> &[JsonVal] {
        match self {
            JsonVal::Arr(a) => a,
            _ => panic!("expected JSON array"),
        }
    }

    pub fn as_f64(&self) -> f64 {
        match self {
            JsonVal::Num(n) => *n,
            _ => panic!("expected JSON number"),
        }
    }

    pub fn as_bool(&self) -> bool {
        match self {
            JsonVal::Bool(b) => *b,
            _ => panic!("expected JSON bool"),
        }
    }

    pub fn get(&self, key: &str) -> &JsonVal {
        self.as_obj()
            .get(key)
            .unwrap_or_else(|| panic!("missing JSON key {key}"))
    }

    pub fn to_f32_vec(&self) -> Vec<f32> {
        self.as_arr().iter().map(|v| v.as_f64() as f32).collect()
    }

    pub fn to_f64_vec(&self) -> Vec<f64> {
        self.as_arr().iter().map(JsonVal::as_f64).collect()
    }
}

pub fn parse_json(src: &str) -> JsonVal {
    let bytes = src.as_bytes();
    let mut pos = 0;
    let val = parse_val(bytes, &mut pos);
    skip_ws(bytes, &mut pos);
    assert_eq!(pos, bytes.len(), "trailing JSON bytes at {pos}");
    val
}

fn skip_ws(b: &[u8], pos: &mut usize) {
    while *pos < b.len() && b[*pos].is_ascii_whitespace() {
        *pos += 1;
    }
}

fn parse_val(b: &[u8], pos: &mut usize) -> JsonVal {
    skip_ws(b, pos);
    match b[*pos] {
        b'{' => parse_obj(b, pos),
        b'[' => parse_arr(b, pos),
        b'"' => JsonVal::Str(parse_str(b, pos)),
        b't' => {
            assert!(b[*pos..].starts_with(b"true"));
            *pos += 4;
            JsonVal::Bool(true)
        }
        b'f' => {
            assert!(b[*pos..].starts_with(b"false"));
            *pos += 5;
            JsonVal::Bool(false)
        }
        b'n' => {
            assert!(b[*pos..].starts_with(b"null"));
            *pos += 4;
            JsonVal::Null
        }
        _ => parse_num(b, pos),
    }
}

fn parse_obj(b: &[u8], pos: &mut usize) -> JsonVal {
    *pos += 1;
    let mut map = BTreeMap::new();
    skip_ws(b, pos);
    if b[*pos] == b'}' {
        *pos += 1;
        return JsonVal::Obj(map);
    }
    loop {
        skip_ws(b, pos);
        let k = parse_str(b, pos);
        skip_ws(b, pos);
        assert_eq!(b[*pos], b':');
        *pos += 1;
        let v = parse_val(b, pos);
        map.insert(k, v);
        skip_ws(b, pos);
        match b[*pos] {
            b',' => *pos += 1,
            b'}' => {
                *pos += 1;
                break;
            }
            c => panic!("unexpected char in object: {}", c as char),
        }
    }
    JsonVal::Obj(map)
}

fn parse_arr(b: &[u8], pos: &mut usize) -> JsonVal {
    *pos += 1;
    let mut arr = Vec::new();
    skip_ws(b, pos);
    if b[*pos] == b']' {
        *pos += 1;
        return JsonVal::Arr(arr);
    }
    loop {
        arr.push(parse_val(b, pos));
        skip_ws(b, pos);
        match b[*pos] {
            b',' => *pos += 1,
            b']' => {
                *pos += 1;
                break;
            }
            c => panic!("unexpected char in array: {}", c as char),
        }
    }
    JsonVal::Arr(arr)
}

fn parse_str(b: &[u8], pos: &mut usize) -> String {
    assert_eq!(b[*pos], b'"');
    *pos += 1;
    let start = *pos;
    while b[*pos] != b'"' {
        if b[*pos] == b'\\' {
            *pos += 2;
        } else {
            *pos += 1;
        }
    }
    let s = std::str::from_utf8(&b[start..*pos]).unwrap().to_owned();
    *pos += 1;
    s
}

fn parse_num(b: &[u8], pos: &mut usize) -> JsonVal {
    let start = *pos;
    while *pos < b.len() {
        let c = b[*pos];
        if c.is_ascii_digit() || matches!(c, b'-' | b'+' | b'.' | b'e' | b'E') {
            *pos += 1;
        } else {
            break;
        }
    }
    let s = std::str::from_utf8(&b[start..*pos]).unwrap();
    JsonVal::Num(s.parse::<f64>().unwrap())
}
