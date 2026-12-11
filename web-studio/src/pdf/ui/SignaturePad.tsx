/**
 * Apparence graphique d'une signature protégée : tracé à la souris/au doigt, nom saisi en écriture
 * manuscrite, ou image importée. Le résultat est un PNG transparent qui devient l'apparence VISIBLE
 * de la signature cryptographique (PAdES) — il ne remplace jamais la signature elle-même.
 */
import { useEffect, useRef, useState } from "react";
import { Eraser, Upload } from "lucide-react";
import type { Pt } from "../core/coords";
import { SIGNATURE_FONTS, cleanImportedSignature, strokesToPng, typedSignatureToPng } from "../ops/sign";

export interface SignatureImage {
  /** PNG (data URL), fond transparent. */
  src: string;
  /** largeur / hauteur. */
  ratio: number;
}

type Tab = "draw" | "type" | "import";

export function SignaturePad({
  onChange,
  initialName = "",
}: {
  /** Appelé à chaque modification ; `null` tant que rien n'est tracé, saisi ou importé. */
  onChange: (img: SignatureImage | null) => void;
  initialName?: string;
}) {
  const [tab, setTab] = useState<Tab>("draw");
  const [colour, setColour] = useState("#0f172a");
  const [typed, setTyped] = useState(initialName);
  const [fontIndex, setFontIndex] = useState(0);
  const [imported, setImported] = useState<SignatureImage | null>(null);
  const [tick, setTick] = useState(0);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const strokes = useRef<Pt[][]>([]);
  const fileRef = useRef<HTMLInputElement>(null);
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;

  // Redessine le tracé quand la couleur ou les traits changent.
  useEffect(() => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext("2d");
    if (!canvas || !ctx) return;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.strokeStyle = colour;
    ctx.lineWidth = 2.4;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    for (const stroke of strokes.current) {
      if (stroke.length < 2) continue;
      ctx.beginPath();
      ctx.moveTo(stroke[0]!.x, stroke[0]!.y);
      for (const pt of stroke.slice(1)) ctx.lineTo(pt.x, pt.y);
      ctx.stroke();
    }
  }, [colour, tick, tab]);

  // Remonte l'image courante au parent.
  useEffect(() => {
    let img: SignatureImage | null = null;
    if (tab === "draw") img = strokesToPng(strokes.current, colour, 2.4);
    else if (tab === "type")
      img = typed.trim() ? typedSignatureToPng(typed, SIGNATURE_FONTS[fontIndex]!.css, colour) : null;
    else img = imported;
    onChangeRef.current(img && img.src ? img : null);
  }, [tab, colour, typed, fontIndex, imported, tick]);

  const startStroke = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    canvas.setPointerCapture(e.pointerId);
    const rect = canvas.getBoundingClientRect();
    const at = (ev: { clientX: number; clientY: number }) => ({
      x: ((ev.clientX - rect.left) / rect.width) * canvas.width,
      y: ((ev.clientY - rect.top) / rect.height) * canvas.height,
    });
    const stroke: Pt[] = [at(e)];
    strokes.current.push(stroke);
    const move = (ev: PointerEvent) => {
      stroke.push(at(ev));
      setTick((v) => v + 1);
    };
    const up = () => {
      canvas.removeEventListener("pointermove", move);
      canvas.removeEventListener("pointerup", up);
      setTick((v) => v + 1);
    };
    canvas.addEventListener("pointermove", move);
    canvas.addEventListener("pointerup", up);
  };

  const TABS: [Tab, string][] = [
    ["draw", "Dessiner"],
    ["type", "Saisir"],
    ["import", "Importer"],
  ];

  return (
    <div className="pdfx-signpad">
      <div className="pdfx-segment pdfx-segment--wide" role="tablist" aria-label="Façon de créer la signature">
        {TABS.map(([k, label]) => (
          <button
            key={k}
            role="tab"
            aria-selected={tab === k}
            className={tab === k ? "is-on" : ""}
            onClick={() => setTab(k)}
          >
            {label}
          </button>
        ))}
      </div>
      <div className="pdfx-sigarea">
        {tab === "draw" && (
          <>
            <canvas
              ref={canvasRef}
              className="pdfx-sigpad"
              width={760}
              height={220}
              onPointerDown={startStroke}
              aria-label="Zone de dessin de la signature"
            />
            <div className="pdfx-sigpad__tools">
              <input
                type="color"
                value={colour}
                onChange={(e) => setColour(e.target.value)}
                title="Couleur d'encre"
                aria-label="Couleur d'encre"
              />
              <button
                className="pdfx-mini"
                onClick={() => {
                  strokes.current = [];
                  setTick((v) => v + 1);
                }}
              >
                <Eraser size={13} /> Effacer
              </button>
            </div>
          </>
        )}
        {tab === "type" && (
          <>
            <input
              className="pdfx-siginput"
              placeholder="Votre nom"
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
              style={{ fontFamily: SIGNATURE_FONTS[fontIndex]!.css, color: colour }}
              aria-label="Nom à écrire en signature"
            />
            <div className="pdfx-sigfonts">
              {SIGNATURE_FONTS.map((f, i) => (
                <button
                  key={f.name}
                  className={i === fontIndex ? "is-on" : ""}
                  style={{ fontFamily: f.css }}
                  onClick={() => setFontIndex(i)}
                >
                  {typed || f.label}
                </button>
              ))}
            </div>
            <input
              type="color"
              value={colour}
              onChange={(e) => setColour(e.target.value)}
              title="Couleur d'encre"
              aria-label="Couleur d'encre"
            />
          </>
        )}
        {tab === "import" && (
          <div className="pdfx-sigimport">
            {imported ? (
              <img src={imported.src} alt="Signature importée" />
            ) : (
              <p>
                Photographiez ou scannez votre signature sur une feuille blanche.
                <br />
                Le fond est rendu transparent automatiquement.
              </p>
            )}
            <button className="pdfx-mini" onClick={() => fileRef.current?.click()}>
              <Upload size={13} /> Choisir une image…
            </button>
            <input
              ref={fileRef}
              type="file"
              accept="image/*"
              hidden
              onChange={(e) => {
                const f = e.target.files?.[0];
                e.target.value = "";
                if (!f) return;
                const reader = new FileReader();
                reader.onload = async () =>
                  setImported(await cleanImportedSignature(reader.result as string, { colour }));
                reader.readAsDataURL(f);
              }}
            />
          </div>
        )}
      </div>
    </div>
  );
}
