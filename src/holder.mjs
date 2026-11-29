// 到場代表。持有本地合成的代表凭据（lab 的 proof 接口模拟已有凭据），
// 在厅口用终端生成的一次性挑战证明自己对报名方登记凭据链的控制权。
export class Holder {
  constructor({ keySource, lab }) {
    this.keySource = keySource; // 名册签认指向的代表凭据来源，如 holder-a
    this.lab = lab;
  }

  // 对终端挑战作答：签认 { challenge, context }。
  prove(challenge, context) {
    return this.lab.proof(this.keySource, challenge.nonce, context);
  }
}
