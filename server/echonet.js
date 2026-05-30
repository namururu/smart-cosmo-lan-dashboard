import dgram from "node:dgram";
import { EventEmitter } from "node:events";

const EHD = Buffer.from([0x10, 0x81]);
const CONTROLLER = Buffer.from([0x05, 0xff, 0x01]);
const NODE_PROFILE = Buffer.from([0x0e, 0xf0, 0x01]);
const SMART_COSMO_PANEL = Buffer.from([0x02, 0x87, 0x01]);

export const DEFAULT_TARGET_IP = process.env.ECHONET_TARGET ?? "192.168.1.100";
export const DEFAULT_TARGET_PORT = Number(process.env.ECHONET_PORT ?? 3610);
export const DEFAULT_DEOJ = process.env.ECHONET_DEOJ ?? "028701";

const commonEpcs = [
  0x80, // operation status
  0x82, // version
  0x88, // fault status
  0x8a, // manufacturer code
  0x9d, // status change announcement property map
  0x9e, // set property map
  0x9f // get property map
];

// Smart Cosmo exposes the 0x0287 distribution-board metering class.
// The exact supported properties vary by firmware/release, so the dashboard asks
// for the broad metering ranges and displays unknown values safely as raw hex.
const distributionBoardCandidates = [
  0xb0, 0xb1, 0xb2, 0xb3, 0xb4, 0xb5, 0xb6, 0xb7,
  0xb8, 0xb9, 0xba, 0xbb, 0xbc, 0xbd, 0xbe,
  0xc0, 0xc1, 0xc2, 0xc3, 0xc4, 0xc5, 0xc6, 0xc7,
  0xc8, 0xc9, 0xca, 0xcb, 0xcc, 0xcd, 0xce, 0xcf,
  0xe0, 0xe1, 0xe2, 0xe3, 0xe4, 0xe5, 0xe6, 0xe7,
  0xe8, 0xe9, 0xea, 0xeb, 0xec, 0xed, 0xee, 0xef
];

export const defaultPollingEpcs = [...commonEpcs, ...distributionBoardCandidates];

export function hexToBuffer(hex) {
  const normalized = hex.replace(/[^0-9a-f]/gi, "");
  if (normalized.length % 2 !== 0) {
    throw new Error(`Invalid hex string: ${hex}`);
  }
  return Buffer.from(normalized, "hex");
}

function nextTid() {
  return Math.floor(Math.random() * 0xffff);
}

function tidBuffer(tid) {
  return Buffer.from([(tid >> 8) & 0xff, tid & 0xff]);
}

function epcList(epcs) {
  return Buffer.concat([
    Buffer.from([epcs.length]),
    ...epcs.map((epc) => Buffer.from([epc, 0x00]))
  ]);
}

export function buildGet({ tid = nextTid(), seoj = CONTROLLER, deoj = SMART_COSMO_PANEL, epcs }) {
  return {
    tid,
    buffer: Buffer.concat([
      EHD,
      tidBuffer(tid),
      seoj,
      Buffer.isBuffer(deoj) ? deoj : hexToBuffer(deoj),
      Buffer.from([0x62]),
      epcList(epcs)
    ])
  };
}

export function parseFrame(buffer) {
  if (buffer.length < 12 || buffer[0] !== 0x10 || buffer[1] !== 0x81) {
    return null;
  }

  const tid = buffer.readUInt16BE(2);
  const seoj = buffer.subarray(4, 7).toString("hex");
  const deoj = buffer.subarray(7, 10).toString("hex");
  const esv = buffer[10];
  const opc = buffer[11];
  let offset = 12;
  const properties = [];

  for (let i = 0; i < opc && offset + 2 <= buffer.length; i += 1) {
    const epc = buffer[offset];
    const pdc = buffer[offset + 1];
    const edt = buffer.subarray(offset + 2, offset + 2 + pdc);
    properties.push({ epc, pdc, edt, hex: edt.toString("hex") });
    offset += 2 + pdc;
  }

  return { tid, seoj, deoj, esv, opc, properties, hex: buffer.toString("hex") };
}

export function parsePropertyMap(edt) {
  if (edt.length === 0) return [];
  const first = edt[0];
  if (first < 16) {
    return [...edt.subarray(1, 1 + first)];
  }

  const epcs = [];
  for (let byteIndex = 0; byteIndex < Math.min(16, edt.length); byteIndex += 1) {
    for (let bit = 0; bit < 8; bit += 1) {
      if ((edt[byteIndex] & (1 << bit)) !== 0) {
        epcs.push(0x80 + bit * 0x10 + byteIndex);
      }
    }
  }
  return [...new Set(epcs)].sort((a, b) => a - b);
}

function signedInt(buffer) {
  if (buffer.length === 1) return buffer.readInt8(0);
  if (buffer.length === 2) return buffer.readInt16BE(0);
  if (buffer.length === 4) return buffer.readInt32BE(0);
  return null;
}

function unsignedInt(buffer) {
  if (buffer.length === 1) return buffer.readUInt8(0);
  if (buffer.length === 2) return buffer.readUInt16BE(0);
  if (buffer.length === 4) return buffer.readUInt32BE(0);
  return null;
}

function decodeMaybeList(edt) {
  const circuitRangeList = decodeCircuitRangeList(edt);
  if (circuitRangeList) return circuitRangeList;

  if (edt.length < 2) return null;
  const count = edt[0];
  const rest = edt.subarray(1);
  const itemSize = count > 0 && rest.length % count === 0 ? rest.length / count : 0;
  if (!count || !itemSize || itemSize > 8) return null;

  const values = [];
  for (let i = 0; i < count; i += 1) {
    const item = rest.subarray(i * itemSize, (i + 1) * itemSize);
    values.push({
      index: i + 1,
      raw: item.toString("hex"),
      signed: signedInt(item),
      unsigned: unsignedInt(item)
    });
  }
  return { count, itemSize, values };
}

function decodeCircuitRangeList(edt) {
  if (edt.length < 6) return null;
  const startCircuit = edt[0];
  const count = edt[1];
  const rest = edt.subarray(2);
  if (!count || rest.length < count * 4) return null;

  const values = [];
  for (let i = 0; i < count; i += 1) {
    const item = rest.subarray(i * 4, i * 4 + 4);
    values.push({
      index: startCircuit + i,
      raw: item.toString("hex"),
      signed: item.readInt32BE(0),
      unsigned: item.readUInt32BE(0)
    });
  }

  return { count, itemSize: 4, startCircuit, values };
}

export function decodeProperty({ epc, edt, hex }) {
  const getMap = epc === 0x9f || epc === 0x9e || epc === 0x9d;
  const oneByteStatus = epc === 0x80 || epc === 0x88;
  const value = signedInt(edt);
  const list = decodeMaybeList(edt);
  const meta = propertyMeta(epc);

  return {
    epc: `0x${epc.toString(16).padStart(2, "0").toUpperCase()}`,
    raw: hex,
    pdc: edt.length,
    value,
    unsigned: unsignedInt(edt),
    list,
    map: getMap ? parsePropertyMap(edt).map((p) => `0x${p.toString(16).padStart(2, "0").toUpperCase()}`) : null,
    label: meta.label,
    description: meta.description,
    unit: meta.unit,
    category: meta.category,
    status:
      oneByteStatus && edt.length === 1
        ? edt[0] === 0x30
          ? "ON"
          : edt[0] === 0x31
            ? "OFF"
            : `0x${edt[0].toString(16)}`
        : null
  };
}

export function propertyLabel(epc) {
  return propertyMeta(epc).label;
}

export function propertyMeta(epc) {
  const catalog = {
    0x80: ["動作状態", "機器が動作中かどうかを示します。0x30 は ON、0x31 は OFF です。", "status", "状態"],
    0x81: ["設置場所", "ECHONET Lite の設置場所コードです。スマートコスモ側の設置場所設定を示します。", "code", "状態"],
    0x82: ["規格Version", "機器が対応する ECHONET Lite 規格バージョン情報です。", "code", "状態"],
    0x83: ["識別番号", "機器を識別するための個体識別情報です。", "id", "状態"],
    0x84: ["瞬時消費電力計測値", "機器自身または対象系統の瞬時消費電力の候補値です。", "W", "瞬時"],
    0x87: ["電流制限設定", "契約/制限電流など、機器が持つ電流制限系の設定値候補です。", "A", "設定"],
    0x88: ["異常発生状態", "異常発生の有無を示します。0x41 は異常あり、0x42 は異常なしの系統です。", "status", "状態"],
    0x89: ["異常内容", "異常時の詳細コードです。0 の場合は異常なしの可能性が高いです。", "code", "状態"],
    0x8a: ["メーカーコード", "メーカーを表す3byteコードです。Panasonic系では 00000b が観測されています。", "code", "状態"],
    0x8b: ["事業場コード", "事業場または製造拠点を示すコードです。", "code", "状態"],
    0x8d: ["製造番号", "機器の製造番号です。", "id", "状態"],
    0x98: ["現在年月日", "機器が保持している現在日付です。", "date", "状態"],
    0x99: ["現在時刻", "機器が保持している現在時刻です。", "time", "状態"],
    0x9d: ["通知プロパティマップ", "状態変化時に通知されるEPCの一覧です。", "map", "マップ"],
    0x9e: ["Setプロパティマップ", "書き込み可能なEPCの一覧です。", "map", "マップ"],
    0x9f: ["Getプロパティマップ", "読み取り可能なEPCの一覧です。", "map", "マップ"],
    0xb0: ["計測回路設定", "計測回路の運用状態や設定に関する値です。", "code", "回路"],
    0xb1: ["計測回路数", "スマートコスモから返る計測回路数です。この環境では31回路が観測されています。", "count", "回路"],
    0xb2: ["計測回路範囲", "以降の回路別リストがどの回路番号から何件分かを示す範囲情報です。", "range", "回路"],
    0xb3: ["回路別積算電力量リスト", "回路ごとの積算値候補です。先頭2byteが開始回路と件数、以降が4byteずつの回路値として観測されています。", "Wh", "積算"],
    0xb4: ["回路別積算関連", "積算値取得に関連する補助プロパティ候補です。", "raw", "積算"],
    0xb7: ["回路別瞬時電力リスト", "回路ごとの瞬時電力です。先頭2byteが開始回路と件数、以降が4byteずつのW値として観測されています。", "W", "瞬時"],
    0xb8: ["主幹/系統 瞬時値候補", "主幹または系統単位の瞬時値候補です。未接続や対象外では fd/fdfd 系の値が返ることがあります。", "W", "瞬時"],
    0xb9: ["主幹/系統 瞬時値候補", "主幹または系統単位の瞬時値候補です。", "W", "瞬時"],
    0xba: ["主幹/系統 瞬時値候補", "主幹または系統単位の瞬時値候補です。", "W", "瞬時"],
    0xbb: ["主幹/系統 補助値候補", "主幹または系統単位の補助値候補です。", "raw", "瞬時"],
    0xbe: ["瞬時電力リスト候補", "瞬時電力のリスト系候補です。未使用時は fdfd などの値が返ることがあります。", "W", "瞬時"],
    0xbf: ["瞬時電力補助値候補", "瞬時電力に関連する補助プロパティ候補です。", "raw", "瞬時"],
    0xc1: ["積算/履歴補助値候補", "積算または履歴取得に関係する補助値候補です。", "raw", "積算"],
    0xc2: ["積算/履歴設定候補", "積算または履歴取得に関係する設定値候補です。", "code", "積算"],
    0xc3: ["積算/履歴補助値候補", "積算または履歴取得に関係する補助値候補です。", "raw", "積算"],
    0xc7: ["電流/電圧系 瞬時候補", "2byte値が複数入る瞬時系の候補です。", "raw", "瞬時"],
    0xc8: ["電流/電圧系 瞬時候補", "2byte値が複数入る瞬時系の候補です。", "raw", "瞬時"],
    0xc9: ["電流/電圧系 補助候補", "電流/電圧系の補助プロパティ候補です。", "raw", "瞬時"],
    0xd1: ["回路1 積算/状態候補", "回路別の積算または状態を表す8byte値候補です。", "raw", "積算"],
    0xd2: ["回路2 積算/状態候補", "回路別の積算または状態を表す8byte値候補です。", "raw", "積算"],
    0xd3: ["回路3 積算/状態候補", "回路別の積算または状態を表す8byte値候補です。", "raw", "積算"],
    0xd4: ["回路4 積算/状態候補", "回路別の積算または状態を表す8byte値候補です。", "raw", "積算"],
    0xd5: ["回路5 積算/状態候補", "回路別の積算または状態を表す8byte値候補です。", "raw", "積算"],
    0xd6: ["回路6 積算/状態候補", "回路別の積算または状態を表す8byte値候補です。", "raw", "積算"],
    0xd7: ["回路7 積算/状態候補", "回路別の積算または状態を表す8byte値候補です。", "raw", "積算"],
    0xd8: ["回路8 積算/状態候補", "回路別の積算または状態を表す8byte値候補です。", "raw", "積算"],
    0xd9: ["回路9 積算/状態候補", "回路別の積算または状態を表す8byte値候補です。", "raw", "積算"],
    0xda: ["回路10 積算/状態候補", "回路別の積算または状態を表す8byte値候補です。", "raw", "積算"],
    0xdb: ["回路11 積算/状態候補", "回路別の積算または状態を表す8byte値候補です。", "raw", "積算"],
    0xdc: ["回路12 積算/状態候補", "回路別の積算または状態を表す8byte値候補です。", "raw", "積算"],
    0xdd: ["回路13 積算/状態候補", "回路別の積算または状態を表す8byte値候補です。", "raw", "積算"],
    0xde: ["回路14 積算/状態候補", "回路別の積算または状態を表す8byte値候補です。", "raw", "積算"],
    0xdf: ["回路15 積算/状態候補", "回路別の積算または状態を表す8byte値候補です。", "raw", "積算"],
    0xe0: ["回路16 積算/状態候補", "回路別の積算または状態を表す8byte値候補です。", "raw", "積算"],
    0xe1: ["回路17 積算/状態候補", "回路別の積算または状態を表す8byte値候補です。", "raw", "積算"],
    0xe2: ["回路18 積算/状態候補", "回路別の積算または状態を表す8byte値候補です。", "raw", "積算"],
    0xe3: ["回路19 積算/状態候補", "回路別の積算または状態を表す8byte値候補です。", "raw", "積算"],
    0xe4: ["回路20 積算/状態候補", "回路別の積算または状態を表す8byte値候補です。", "raw", "積算"],
    0xe5: ["回路21 積算/状態候補", "回路別の積算または状態を表す8byte値候補です。", "raw", "積算"],
    0xe6: ["回路22 積算/状態候補", "回路別の積算または状態を表す8byte値候補です。", "raw", "積算"],
    0xe7: ["回路23 積算/状態候補", "回路別の積算または状態を表す8byte値候補です。", "raw", "積算"],
    0xe8: ["回路24 積算/状態候補", "回路別の積算または状態を表す8byte値候補です。", "raw", "積算"],
    0xe9: ["回路25 積算/状態候補", "回路別の積算または状態を表す8byte値候補です。", "raw", "積算"],
    0xea: ["回路26 積算/状態候補", "回路別の積算または状態を表す8byte値候補です。", "raw", "積算"],
    0xeb: ["回路27 積算/状態候補", "回路別の積算または状態を表す8byte値候補です。", "raw", "積算"],
    0xec: ["回路28 積算/状態候補", "回路別の積算または状態を表す8byte値候補です。", "raw", "積算"],
    0xed: ["回路29 積算/状態候補", "回路別の積算または状態を表す8byte値候補です。", "raw", "積算"],
    0xee: ["回路30 積算/状態候補", "回路別の積算または状態を表す8byte値候補です。", "raw", "積算"],
    0xef: ["回路31 積算/状態候補", "回路別の積算または状態を表す8byte値候補です。", "raw", "積算"],
    0xf1: ["スマートコスモ設定候補", "機種固有の設定または状態コード候補です。", "raw", "機種固有"],
    0xf2: ["スマートコスモ設定候補", "機種固有の設定または状態コード候補です。", "raw", "機種固有"],
    0xf3: ["スマートコスモ設定候補", "機種固有の設定または状態コード候補です。", "raw", "機種固有"],
    0xf4: ["スマートコスモ設定候補", "機種固有の設定または状態コード候補です。", "raw", "機種固有"],
    0xf5: ["スマートコスモ設定候補", "機種固有の設定または状態コード候補です。", "raw", "機種固有"],
    0xf6: ["スマートコスモ設定候補", "機種固有の設定または状態コード候補です。", "raw", "機種固有"],
    0xf7: ["スマートコスモ設定候補", "機種固有の設定または状態コード候補です。", "raw", "機種固有"],
    0xf8: ["スマートコスモ設定候補", "機種固有の長い状態/設定ビット列候補です。", "raw", "機種固有"],
    0xf9: ["スマートコスモ設定候補", "機種固有の設定または状態コード候補です。", "raw", "機種固有"],
    0xfa: ["スマートコスモ設定候補", "機種固有の設定または状態コード候補です。", "raw", "機種固有"]
  };
  const [label, description, unit, category] = catalog[epc] ?? ["未定義/機種依存", "このEPCは機器固有または未マッピングです。raw値を保存し、実測と仕様を照合して意味を確定します。", "raw", "未分類"];
  return { label, description, unit, category };
}

export class EchonetClient extends EventEmitter {
  constructor({ targetIp = DEFAULT_TARGET_IP, port = DEFAULT_TARGET_PORT } = {}) {
    super();
    this.targetIp = targetIp;
    this.port = port;
    this.socket = dgram.createSocket({ type: "udp4", reuseAddr: true });
    this.pending = new Map();
    this.boundPort = null;

    this.socket.on("message", (message, rinfo) => {
      const frame = parseFrame(message);
      if (!frame) return;
      this.emit("frame", { frame, rinfo });
      const pending = this.pending.get(frame.tid);
      if (pending) {
        clearTimeout(pending.timer);
        this.pending.delete(frame.tid);
        pending.resolve({ frame, rinfo });
      }
    });
  }

  async bind() {
    if (this.boundPort) return this.boundPort;
    try {
      await new Promise((resolve, reject) => {
        this.socket.once("error", reject);
        this.socket.bind(this.port, () => {
          this.socket.off("error", reject);
          resolve();
        });
      });
      this.boundPort = this.port;
    } catch (error) {
      await new Promise((resolve, reject) => {
        this.socket.removeAllListeners("error");
        this.socket.once("error", reject);
        this.socket.bind(0, () => {
          this.socket.off("error", reject);
          resolve();
        });
      });
      this.boundPort = this.socket.address().port;
      this.emit("warning", `UDP ${this.port} を使えないため ${this.boundPort} から送信します: ${error.message}`);
    }
    return this.boundPort;
  }

  async get({ deoj = DEFAULT_DEOJ, epcs = [0x80], timeoutMs = 1800 }) {
    await this.bind();
    const { tid, buffer } = buildGet({ deoj, epcs });
    const result = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(tid);
        reject(new Error(`ECHONET timeout: ${this.targetIp} TID=${tid}`));
      }, timeoutMs);
      this.pending.set(tid, { resolve, reject, timer });
    });

    this.socket.send(buffer, this.port, this.targetIp);
    return result;
  }

  async discoverObjects() {
    const response = await this.get({ deoj: NODE_PROFILE, epcs: [0xd6], timeoutMs: 2500 });
    const property = response.frame.properties.find((p) => p.epc === 0xd6);
    if (!property || property.edt.length < 1) return [];
    const count = property.edt[0];
    const objects = [];
    for (let i = 0; i < count; i += 1) {
      const start = 1 + i * 3;
      if (start + 3 <= property.edt.length) {
        objects.push(property.edt.subarray(start, start + 3).toString("hex"));
      }
    }
    return objects;
  }

  close() {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error("ECHONET client closed"));
    }
    this.pending.clear();
    this.socket.close();
  }
}
