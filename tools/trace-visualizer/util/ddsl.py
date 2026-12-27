"""Minimal parser for Dandelion composition files (`.ddsl`).

Supported grammar (whitespace-insensitive, `#` and `/* */` comments are ignored; `//` line comments
right before a statement are kept as its note, see below):

    function NAME (PARAM, ...) => (OUT, ...);
    metafunction NAME (PARAM, ...);
    composition NAME (IN, ...) => (OUT, ...) {
        FUNC (PARAM = [optional] DIST SET, PARAM = DIST {SET, SET}, ...) => (SET = OUT, ...) [by ...];
        META (PARAM = SET, ...)(SET, ...) => (SET, ...);
        ...
    }

A metafunction application passes the sets of its second list on to the plan its planner returns,
and binds the plan's outputs to the sets listed after `=>`. Its data entries are its parameters
followed by the passed sets (see `Statement.params`).

plume writes a note above each stage's statement: what it computes, e.g.
`// stage 4 · join · JOIN(inner: l_orderkey = o_orderkey) → AGGREGATE(by o_orderkey: sum) · split 12`.
`Statement.note` is the raw text, `parse_note` splits it into stage, kind, operators and split.

The `optional` modifier and the distribution keyword (`all`, `each`, `keyed`, ...) are optional. Everything between `by`
and the terminating `;` is kept verbatim as the statement's join clause.
"""

import re
from dataclasses import dataclass, field
from pathlib import Path


class DdslError(Exception):
    pass


@dataclass
class Function:
    name: str
    params: list[str]   # input set names, in order (= order of the trace's data entries)
    outputs: list[str]  # output set names, in order
    meta: bool = False  # metafunction: its outputs are defined by each application


@dataclass
class Arg:
    param: str          # input set of the function
    dist: str | None    # distribution keyword (all, each, keyed, ...)
    sources: list[str]  # composition-level sets feeding this input set
    optional: bool = False  # input set marked `optional`


@dataclass
class Statement:
    func: str
    args: list[Arg]
    outputs: dict[str, str]  # function output set -> composition-level set it is bound to
    by: str | None           # join clause, e.g. "regionInfo inner inBuffers"
    passed: list[str] = field(default_factory=list)  # metafunction application: sets passed to the plan
    note: str | None = None  # the `//` comment line(s) right above the statement

    def function(self, fn: "Function") -> "Function":
        """The signature of this application: a metafunction's also has the passed sets as inputs and
        the application's own outputs."""
        if not fn.meta:
            return fn
        return Function(fn.name, fn.params + self.passed, list(self.outputs), meta=True)


@dataclass
class Composition:
    name: str
    inputs: list[str]
    outputs: list[str]
    statements: list[Statement] = field(default_factory=list)


@dataclass
class Program:
    functions: dict[str, Function] = field(default_factory=dict)
    compositions: dict[str, Composition] = field(default_factory=dict)


_TOKEN = re.compile(r"\s*(//[^\n]*|#[^\n]*|=>|[(){},;=]|[A-Za-z_][A-Za-z0-9_.\-]*|\S)")
_BLOCK_COMMENTS = re.compile(r"/\*.*?\*/", re.S)

_NOTE_OP = re.compile(r"([A-Z][A-Z_]*)(?:\((.*)\))?$", re.S)


def parse_note(note: str | None) -> dict | None:
    """A plume stage note as {text, stage, kind, ops: [{op, detail}], split}; fields it lacks are None.
    E.g. "stage 1 · scan item · FILTER(i_manufact_id = 128) → PROJECTION(3 cols) · split 12"."""
    if not note:
        return None
    out = {"text": note, "stage": None, "kind": None, "ops": [], "split": None}
    parts = [p.strip() for p in note.split(" · ")]
    if parts and re.fullmatch(r"stage \d+", parts[0]):
        out["stage"] = int(parts.pop(0).split()[1])
    if parts and re.fullmatch(r"split \d+", parts[-1]):
        out["split"] = int(parts.pop().split()[1])
    rest = []
    for p in parts:
        ops = [_NOTE_OP.match(x.strip()) for x in p.split(" → ")]
        if out["kind"] is not None and all(ops):
            out["ops"] += [{"op": m.group(1), "detail": m.group(2)} for m in ops]
        elif out["kind"] is None and not (all(ops) and len(parts) == 1 and "(" in p):
            out["kind"] = p
        else:
            rest.append(p)
    if rest:
        out["kind"] = " · ".join(filter(None, [out["kind"], *rest]))
    return out


class _Parser:
    def __init__(self, text: str, source: str):
        text = _BLOCK_COMMENTS.sub(" ", text)
        self.tokens: list[str] = []
        self.notes: dict[int, str] = {}  # token index -> the `//` lines right before that token
        pending: list[str] = []
        for m in _TOKEN.finditer(text):
            tok = m.group(1)
            if not tok:
                continue
            if tok.startswith("//"):
                pending.append(tok[2:].strip())
            elif tok.startswith("#"):
                continue
            else:
                if pending:
                    self.notes[len(self.tokens)] = " ".join(x for x in pending if x)
                    pending = []
                self.tokens.append(tok)
        self.pos = 0
        self.source = source

    def error(self, msg: str) -> DdslError:
        near = " ".join(self.tokens[max(0, self.pos - 3):self.pos + 3])
        return DdslError(f"{self.source}: {msg} (near '{near}')")

    def peek(self) -> str | None:
        return self.tokens[self.pos] if self.pos < len(self.tokens) else None

    def next(self) -> str:
        tok = self.peek()
        if tok is None:
            raise self.error("unexpected end of file")
        self.pos += 1
        return tok

    def expect(self, tok: str) -> None:
        got = self.next()
        if got != tok:
            self.pos -= 1
            raise self.error(f"expected '{tok}', got '{got}'")

    def ident(self) -> str:
        tok = self.next()
        if not re.match(r"[A-Za-z_]", tok):
            self.pos -= 1
            raise self.error(f"expected identifier, got '{tok}'")
        return tok

    def ident_list(self) -> list[str]:
        self.expect("(")
        names = []
        while self.peek() != ")":
            names.append(self.ident())
            if self.peek() == ",":
                self.next()
        self.expect(")")
        return names

    def program(self, prog: Program) -> None:
        while self.peek() is not None:
            kw = self.next()
            if kw == "function":
                name = self.ident()
                params = self.ident_list()
                self.expect("=>")
                outputs = self.ident_list()
                self.expect(";")
                prog.functions[name] = Function(name, params, outputs)
            elif kw == "metafunction":
                name = self.ident()
                params = self.ident_list()
                self.expect(";")
                prog.functions[name] = Function(name, params, [], meta=True)
            elif kw == "composition":
                comp = self.composition()
                prog.compositions[comp.name] = comp
            else:
                self.pos -= 1
                raise self.error(f"expected 'function', 'metafunction' or 'composition', got '{kw}'")

    def composition(self) -> Composition:
        comp = Composition(self.ident(), [], [])
        comp.inputs = self.ident_list()
        self.expect("=>")
        comp.outputs = self.ident_list()
        self.expect("{")
        while self.peek() != "}":
            comp.statements.append(self.statement())
        self.expect("}")
        if self.peek() == ";":
            self.next()
        return comp

    def statement(self) -> Statement:
        note = self.notes.get(self.pos) or None
        func = self.ident()
        self.expect("(")
        args = []
        while self.peek() != ")":
            param = self.ident()
            self.expect("=")
            optional = False
            if self.peek() == "optional" and self.pos + 1 < len(self.tokens) \
                    and self.tokens[self.pos + 1] not in (",", ")"):
                self.next()
                optional = True
            dist = None
            if self.peek() not in ("{", ",", ")") and self.pos + 1 < len(self.tokens) \
                    and self.tokens[self.pos + 1] not in (",", ")"):
                dist = self.ident()
            if self.peek() == "{":
                self.next()
                sources = []
                while self.peek() != "}":
                    sources.append(self.ident())
                    if self.peek() == ",":
                        self.next()
                self.expect("}")
            else:
                sources = [self.ident()]
            args.append(Arg(param, dist, sources, optional))
            if self.peek() == ",":
                self.next()
        self.expect(")")
        passed = []
        if self.peek() == "(":  # metafunction application: sets passed to the plan
            passed = self.ident_list()
            args += [Arg(name, None, [name]) for name in passed]
        self.expect("=>")
        self.expect("(")
        outputs = {}
        while self.peek() != ")":
            target = self.ident()
            if self.peek() == "=":
                self.next()
                outputs[self.ident()] = target
            else:  # plain set (outputs of a metafunction application)
                outputs[target] = target
            if self.peek() == ",":
                self.next()
        self.expect(")")
        by = None
        if self.peek() == "by":
            self.next()
            words = []
            while self.peek() not in (";", None):
                words.append(self.next())
            by = " ".join(words)
        self.expect(";")
        return Statement(func, args, outputs, by, passed, note)


def parse(text: str, prog: Program | None = None, source: str = "<ddsl>") -> Program:
    prog = prog or Program()
    _Parser(text, source).program(prog)
    return prog


def read(paths: list[str]) -> Program:
    """Parses all given files (directories are searched for `*.ddsl`) into one program."""
    prog = Program()
    for p in paths:
        path = Path(p)
        files = sorted(path.glob("*.ddsl")) if path.is_dir() else [path]
        for f in files:
            parse(f.read_text(), prog, str(f))
    return prog
