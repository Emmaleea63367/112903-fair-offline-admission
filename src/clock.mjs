// 可推进的本地演练时钟。资料约定里的一切时刻都以它为准：
// 厅口判定窗口、发证台判定排期、公开登记判定"当天"都只看各自的本地时钟。
export class RehearsalClock {
  constructor(start) {
    this.ms = start ? Date.parse(start) : Date.now();
    if (Number.isNaN(this.ms)) throw new Error(`无法识别的起始时刻: ${start}`);
  }

  now() {
    return this.ms;
  }

  iso() {
    return new Date(this.ms).toISOString();
  }

  // 当天（按 UTC 日期），用于公开体验的"当天报名凭据"
  day() {
    return this.iso().slice(0, 10);
  }

  set(iso) {
    const ms = Date.parse(iso);
    if (Number.isNaN(ms)) throw new Error(`无法识别的时刻: ${iso}`);
    this.ms = ms;
    return this.iso();
  }

  advance(seconds) {
    this.ms += Math.round(seconds * 1000);
    return this.iso();
  }
}
