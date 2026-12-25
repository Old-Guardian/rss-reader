export class Checks {
  passed = 0;
  failed = 0;
  failures: string[] = [];

  pass(label: string, detail?: string): void {
    this.passed += 1;
    console.log(`PASS  ${label}${detail ? ` — ${detail}` : ""}`);
  }

  fail(label: string, detail?: string): void {
    this.failed += 1;
    this.failures.push(label);
    console.log(`FAIL  ${label}${detail ? ` — ${detail}` : ""}`);
  }

  check(condition: boolean, label: string, detail?: string): boolean {
    if (condition) {
      this.pass(label, detail);
      return true;
    }
    this.fail(label, detail);
    return false;
  }

  info(line: string): void {
    console.log(`INFO  ${line}`);
  }

  summary(title: string): boolean {
    const ok = this.failed === 0;
    console.log(
      `${title}: ${ok ? "PASS" : "FAIL"} (${this.passed} passed, ${this.failed} failed)`
    );
    if (!ok) {
      console.log(`Failed checks: ${this.failures.join("; ")}`);
    }
    return ok;
  }
}
