function foo(a, b) { if (a) { return b; } return 0; }
function foo(a) { return a; }
const arrow = (x) => x + 1;
const long = () => { let s = 0; for (let i = 0; i < 10; i++) { if (i % 2) { s += i; } else { s -= i; } } return s; };
class A {
  constructor() { this.x = 1; }
  m1() { foo(1); this.h(); }
  static sm() { arrow(2); }
  get g() { return this.x; }
}
function top() { foo(1); arrow(2); const inner = (z) => z; inner(3); }
export function ex() {}
