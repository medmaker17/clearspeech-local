/**
 * Minimal, zero-dependency ONNX ModelProto protobuf wire parser to extract
 * `metadata_props` (field 14, repeated StringStringEntryProto) directly from
 * user-imported `.onnx` files (e.g. DPDFNet-8 HR) without needing a companion JSON file.
 */

export interface DpdfNetMeta {
  state_size: number;
  erb_norm_state_size: number;
  spec_norm_state_size: number;
  erb_norm_init: number[];
  spec_norm_init: number[];
}

function readVarint(bytes: Uint8Array, offset: number): [number, number] {
  let result = 0;
  let multiplier = 1;
  let pos = offset;
  while (pos < bytes.length) {
    const b = bytes[pos++];
    result += (b & 0x7f) * multiplier;
    if ((b & 0x80) === 0) {
      return [result, pos];
    }
    multiplier *= 128;
    if (pos - offset > 10) {
      throw new Error('ONNX_META_INVALID_VARINT');
    }
  }
  throw new Error('ONNX_META_TRUNCATED_VARINT');
}

function skipField(bytes: Uint8Array, offset: number, wireType: number): number {
  switch (wireType) {
    case 0: {
      const [, next] = readVarint(bytes, offset);
      return next;
    }
    case 1:
      return offset + 8;
    case 2: {
      const [len, start] = readVarint(bytes, offset);
      return start + len;
    }
    case 5:
      return offset + 4;
    default:
      throw new Error(`ONNX_META_UNSUPPORTED_WIRE_TYPE_${wireType}`);
  }
}

function decodeStringEntry(bytes: Uint8Array, start: number, end: number, decoder: TextDecoder): [string, string] {
  let key = '';
  let value = '';
  let pos = start;
  while (pos < end) {
    const [tag, afterTag] = readVarint(bytes, pos);
    const field = Math.floor(tag / 8);
    const wire = tag & 7;
    if (wire === 2 && (field === 1 || field === 2)) {
      const [len, strStart] = readVarint(bytes, afterTag);
      const strEnd = strStart + len;
      const text = decoder.decode(bytes.subarray(strStart, strEnd));
      if (field === 1) key = text;
      else value = text;
      pos = strEnd;
    } else {
      pos = skipField(bytes, afterTag, wire);
    }
  }
  return [key, value];
}

export function parseOnnxMetadataProps(bytes: Uint8Array): Record<string, string> {
  const props: Record<string, string> = {};
  const decoder = new TextDecoder('utf-8');
  let pos = 0;
  while (pos < bytes.length) {
    const [tag, afterTag] = readVarint(bytes, pos);
    const field = Math.floor(tag / 8);
    const wire = tag & 7;
    if (field === 14 && wire === 2) {
      const [len, entryStart] = readVarint(bytes, afterTag);
      const entryEnd = entryStart + len;
      if (entryEnd > bytes.length) throw new Error('ONNX_META_TRUNCATED_ENTRY');
      const [k, v] = decodeStringEntry(bytes, entryStart, entryEnd, decoder);
      if (k) props[k] = v;
      pos = entryEnd;
    } else {
      pos = skipField(bytes, afterTag, wire);
      if (pos > bytes.length) throw new Error('ONNX_META_TRUNCATED_FIELD');
    }
  }
  return props;
}

export function extractDpdfNetMetaFromOnnx(bytes: Uint8Array): DpdfNetMeta {
  const props = parseOnnxMetadataProps(bytes);
  const stateSize = Number(props.state_size);
  const erbSize = Number(props.erb_norm_state_size);
  const specSize = Number(props.spec_norm_state_size);
  if (!Number.isFinite(stateSize) || stateSize <= 0 || !props.erb_norm_init || !props.spec_norm_init) {
    throw new Error('DPDFNET_ONNX_METADATA_MISSING');
  }
  const erbInit = props.erb_norm_init.split(',').map((s) => Number(s));
  const specInit = props.spec_norm_init.split(',').map((s) => Number(s));
  if (erbInit.some((n) => !Number.isFinite(n)) || specInit.some((n) => !Number.isFinite(n))) {
    throw new Error('DPDFNET_ONNX_METADATA_INVALID');
  }
  return {
    state_size: stateSize,
    erb_norm_state_size: Number.isFinite(erbSize) ? erbSize : erbInit.length,
    spec_norm_state_size: Number.isFinite(specSize) ? specSize : specInit.length,
    erb_norm_init: erbInit,
    spec_norm_init: specInit,
  };
}
