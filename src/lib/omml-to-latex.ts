/**
 * Bounded Office Math Markup Language (OMML) to LaTeX converter.
 *
 * Parses `<m:oMath>` / `<m:oMathPara>` XML elements commonly embedded in
 * Word (`.docx`) and PowerPoint (`.pptx`, wrapped in `<a14:m>` or `<mc:AlternateContent>`)
 * into readable LaTeX syntax (`\frac{a}{b}`, `x^{2}`, `\sqrt{x}`, `\sum`, `\int`, matrices)
 * so mathematical formulas are preserved rather than silently dropped by raw-text extractors.
 *
 * Strictly read-only, deterministic, and recursion-bounded (`MAX_OMML_DEPTH = 32`).
 */

const MAX_OMML_DEPTH = 32;

const NARY_SYMBOL_TO_LATEX: Record<string, string> = {
  "\u2211": "\\sum",
  "\u220f": "\\prod",
  "\u222b": "\\int",
  "\u222c": "\\iint",
  "\u222d": "\\iiint",
  "\u222e": "\\oint",
  "\u22c3": "\\bigcup",
  "\u22c2": "\\bigcap",
};

interface XmlNodeLike {
  nodeType: number;
  nodeName?: string;
  localName?: string | null;
  namespaceURI?: string | null;
  nodeValue?: string | null;
  textContent?: string | null;
  childNodes?: { length: number; item?: (idx: number) => XmlNodeLike | null; [idx: number]: XmlNodeLike | undefined };
  getAttribute?: (name: string) => string | null;
}

function getLocalName(node: XmlNodeLike): string {
  const raw = node.localName ?? node.nodeName ?? "";
  const colonIdx = raw.indexOf(":");
  return colonIdx >= 0 ? raw.slice(colonIdx + 1) : raw;
}

function getChildElements(node: XmlNodeLike): XmlNodeLike[] {
  const list = node.childNodes;
  if (!list) return [];
  const children: XmlNodeLike[] = [];
  for (let i = 0; i < list.length; i++) {
    const child = typeof list.item === "function" ? list.item(i) : list[i];
    if (child && child.nodeType === 1) {
      children.push(child);
    }
  }
  return children;
}

function findDirectChild(node: XmlNodeLike, localName: string): XmlNodeLike | null {
  for (const child of getChildElements(node)) {
    if (getLocalName(child) === localName) return child;
  }
  return null;
}

function getAttrVal(prNode: XmlNodeLike | null, propLocalName: string): string | null {
  if (!prNode) return null;
  const prop = findDirectChild(prNode, propLocalName);
  if (!prop || typeof prop.getAttribute !== "function") return null;
  return prop.getAttribute("m:val") ?? prop.getAttribute("val");
}

function convertChildren(node: XmlNodeLike, depth: number): string {
  if (depth > MAX_OMML_DEPTH) return "";
  const list = node.childNodes;
  if (!list) return "";
  let out = "";
  for (let i = 0; i < list.length; i++) {
    const child = typeof list.item === "function" ? list.item(i) : list[i];
    if (!child) continue;
    if (child.nodeType === 3) {
      out += child.nodeValue ?? "";
    } else if (child.nodeType === 1) {
      out += ommlNodeToLatex(child, depth + 1);
    }
  }
  return out;
}

function ommlNodeToLatex(node: XmlNodeLike, depth: number): string {
  if (depth > MAX_OMML_DEPTH) return "";
  const name = getLocalName(node);

  // Skip property metadata elements (except when queried directly by parent)
  if (name.endsWith("Pr")) return "";

  switch (name) {
    case "t":
      return node.textContent ?? "";

    case "f": {
      const num = findDirectChild(node, "num");
      const den = findDirectChild(node, "den");
      const numStr = num ? convertChildren(num, depth + 1).trim() : "";
      const denStr = den ? convertChildren(den, depth + 1).trim() : "";
      if (!numStr && !denStr) return "";
      return `\\frac{${numStr}}{${denStr}}`;
    }

    case "sSup": {
      const e = findDirectChild(node, "e");
      const sup = findDirectChild(node, "sup");
      const base = e ? convertChildren(e, depth + 1).trim() : "";
      const exp = sup ? convertChildren(sup, depth + 1).trim() : "";
      return `${base}^{${exp}}`;
    }

    case "sSub": {
      const e = findDirectChild(node, "e");
      const sub = findDirectChild(node, "sub");
      const base = e ? convertChildren(e, depth + 1).trim() : "";
      const subStr = sub ? convertChildren(sub, depth + 1).trim() : "";
      return `${base}_{${subStr}}`;
    }

    case "sSubSup": {
      const e = findDirectChild(node, "e");
      const sub = findDirectChild(node, "sub");
      const sup = findDirectChild(node, "sup");
      const base = e ? convertChildren(e, depth + 1).trim() : "";
      const subStr = sub ? convertChildren(sub, depth + 1).trim() : "";
      const supStr = sup ? convertChildren(sup, depth + 1).trim() : "";
      return `${base}_{${subStr}}^{${supStr}}`;
    }

    case "rad": {
      const deg = findDirectChild(node, "deg");
      const e = findDirectChild(node, "e");
      const degStr = deg ? convertChildren(deg, depth + 1).trim() : "";
      const eStr = e ? convertChildren(e, depth + 1).trim() : "";
      return degStr ? `\\sqrt[${degStr}]{${eStr}}` : `\\sqrt{${eStr}}`;
    }

    case "nary": {
      const pr = findDirectChild(node, "naryPr");
      const rawChr = getAttrVal(pr, "chr") ?? "∫";
      const op = NARY_SYMBOL_TO_LATEX[rawChr] ?? rawChr;
      const sub = findDirectChild(node, "sub");
      const sup = findDirectChild(node, "sup");
      const e = findDirectChild(node, "e");
      const subStr = sub ? convertChildren(sub, depth + 1).trim() : "";
      const supStr = sup ? convertChildren(sup, depth + 1).trim() : "";
      const bodyStr = e ? convertChildren(e, depth + 1).trim() : "";
      return `${op}${subStr ? `_{${subStr}}` : ""}${supStr ? `^{${supStr}}` : ""} ${bodyStr}`.trim();
    }

    case "d": {
      const pr = findDirectChild(node, "dPr");
      const beg = getAttrVal(pr, "begChr") ?? "(";
      const end = getAttrVal(pr, "endChr") ?? ")";
      const sep = getAttrVal(pr, "sepChr") ?? ",";
      const parts = getChildElements(node)
        .filter((c) => getLocalName(c) === "e")
        .map((c) => convertChildren(c, depth + 1).trim())
        .filter(Boolean);
      const l = beg === "{" ? "\\{" : beg;
      const r = end === "}" ? "\\}" : end;
      return `${l}${parts.join(`${sep} `)}${r}`;
    }

    case "m": {
      const rows = getChildElements(node)
        .filter((c) => getLocalName(c) === "mr")
        .map((mr) =>
          getChildElements(mr)
            .filter((c) => getLocalName(c) === "e")
            .map((cell) => convertChildren(cell, depth + 1).trim())
            .join(" & ")
        )
        .filter(Boolean);
      if (rows.length === 0) return "";
      return `\\begin{matrix} ${rows.join(" \\\\ ")} \\end{matrix}`;
    }

    case "eqArr": {
      const lines = getChildElements(node)
        .filter((c) => getLocalName(c) === "e")
        .map((e) => convertChildren(e, depth + 1).trim())
        .filter(Boolean);
      return lines.join(" \\\\ ");
    }

    case "bar": {
      const pr = findDirectChild(node, "barPr");
      const pos = getAttrVal(pr, "pos") ?? "top";
      const e = findDirectChild(node, "e");
      const inner = e ? convertChildren(e, depth + 1).trim() : "";
      return pos === "bot" ? `\\underline{${inner}}` : `\\overline{${inner}}`;
    }

    case "acc": {
      const pr = findDirectChild(node, "accPr");
      const chr = getAttrVal(pr, "chr") ?? "\u0302";
      const e = findDirectChild(node, "e");
      const inner = e ? convertChildren(e, depth + 1).trim() : "";
      if (chr === "\u0302" || chr === "^") return `\\hat{${inner}}`;
      if (chr === "\u20d7" || chr === "→") return `\\vec{${inner}}`;
      if (chr === "\u0304" || chr === "¯") return `\\bar{${inner}}`;
      if (chr === "\u0303" || chr === "~") return `\\tilde{${inner}}`;
      return inner;
    }

    case "limLow":
    case "limUpp": {
      const e = findDirectChild(node, "e");
      const lim = findDirectChild(node, "lim");
      const base = e ? convertChildren(e, depth + 1).trim() : "";
      const limStr = lim ? convertChildren(lim, depth + 1).trim() : "";
      const cmd = name === "limLow" ? "_" : "^";
      return `${base}${limStr ? `${cmd}{${limStr}}` : ""}`;
    }

    default:
      return convertChildren(node, depth + 1);
  }
}

/**
 * Converts an `<m:oMath>` or `<m:oMathPara>` element into delimited math text
 * (returns `""` if empty).
 */
export function extractOmmlElementAsLatex(node: XmlNodeLike, displayBlock = false): string {
  const latex = ommlNodeToLatex(node, 0).replace(/\s+/g, " ").trim();
  if (!latex) return "";
  return displayBlock ? `$$${latex}$$` : `$${latex}$`;
}
