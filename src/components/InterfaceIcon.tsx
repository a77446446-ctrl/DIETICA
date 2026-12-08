import { useId, type ReactNode } from 'react'
import {
  Activity, ArrowLeft, ArrowRight, BookOpen, CalendarClock, Camera, ChartColumn, CheckCircle2, ChevronDown,
  CircuitBoard, Copy, Database, Download, Droplet, ExternalLink, Eye, EyeOff, FlaskConical, Heart, Lightbulb,
  FilePenLine, LogOut, MessageSquarePlus, Mic, MicOff, Moon, Pencil, Plus, Printer, RefreshCw, Save, ScanBarcode, Search,
  Settings2, ShieldCheck, Sun, SwitchCamera, Target, Trash2, TrendingUp, TriangleAlert, Upload, Utensils, Weight, X,
} from 'lucide-react'

const glyphs = {
  'admin-api': ShieldCheck,
  aktivnost: Activity,
  analizy: FlaskConical,
  'baza-produktov': Database,
  'vneshnyaya-ssylka': ExternalLink,
  'vvod-teksta': FilePenLine,
  'dinamika-vesa': TrendingUp,
  dnevnik: BookOpen,
  'foto-edy': Camera,
  golos: Mic,
  izbrannoe: Heart,
  'kalorii-7-dney': ChartColumn,
  kamera: Camera,
  kopirovat: Copy,
  nadiktovat: Mic,
  obnovit: RefreshCw,
  'ostanovit-mikrofon': MicOff,
  parametry: Settings2,
  poisk: Search,
  pechat: Printer,
  'pereklyuchit-kameru': SwitchCamera,
  'podtverzhdeno': CheckCircle2,
  'pokazat-parol': Eye,
  'position-api': CircuitBoard,
  'progress-i-sovety': TrendingUp,
  raspisanie: CalendarClock,
  raskryt: ChevronDown,
  redaktirovat: Pencil,
  'rekomendatsii-bzhu': Lightbulb,
  shtrihkod: ScanBarcode,
  skachat: Download,
  'skryt-parol': EyeOff,
  sohranit: Save,
  'svetlaya-tema': Sun,
  'svoy-produkt': Plus,
  'temnaya-tema': Moon,
  tsel: Target,
  udalit: Trash2,
  utochnit: MessageSquarePlus,
  ves: Weight,
  vlevo: ArrowLeft,
  vyiti: LogOut,
  voda: Droplet,
  vpravo: ArrowRight,
  'zagruzit-foto': Upload,
  zakryt: X,
  preduprezhdenie: TriangleAlert,
  pribory: Utensils,
}

export type InterfaceIconName = keyof typeof glyphs

export function isInterfaceIcon(name: string): name is InterfaceIconName {
  return Object.hasOwn(glyphs, name)
}

const camera = (
  <>
    <path d="M4.6 7.3h3.1l1.5-2.2h5.6l1.5 2.2h3.1a2.1 2.1 0 0 1 2.1 2.1v8.4a2.1 2.1 0 0 1-2.1 2.1H4.6a2.1 2.1 0 0 1-2.1-2.1V9.4a2.1 2.1 0 0 1 2.1-2.1Z" />
    <circle cx="12" cy="13.3" r="3.6" fill="var(--interface-icon-recess)" />
    <path d="M10.6 12a1.8 1.8 0 0 1 1.4-.7M17.9 10.1h1.1M5.2 9.5h2.1" opacity=".8" strokeWidth="1.3" />
  </>
)

const microphone = (
  <>
    <rect x="8.5" y="2.5" width="7" height="12.3" rx="3.5" />
    <path d="M5.3 10.6v1.2a6.7 6.7 0 0 0 13.4 0v-1.2M12 18.5v3M9 21.5h6" fill="none" />
    <path d="M10.8 6.1v3.6M13.8 7.8h1.6M13.8 10.6h1.6" opacity=".7" strokeWidth="1.15" />
  </>
)

const barcode = (
  <>
    <rect x="4.7" y="4.3" width="14.6" height="15.4" rx="2.2" stroke="none" />
    <path d="M8 3H5a2 2 0 0 0-2 2v3m13-5h3a2 2 0 0 1 2 2v3M3 16v3a2 2 0 0 0 2 2h3m8 0h3a2 2 0 0 0 2-2v-3" fill="none" />
    <path d="M7 8v8m5-8v8m4.7-8v8" strokeWidth="1.25" />
    <path d="M9.6 8v8m4.9-8v8" strokeWidth="1.9" />
  </>
)

const progressBars = (
  <>
    <rect x="3.2" y="15.2" width="3.2" height="5.3" rx="1.1" />
    <rect x="8.1" y="11.8" width="3.2" height="8.7" rx="1.1" />
    <rect x="13" y="8.2" width="3.2" height="12.3" rx="1.1" />
    <rect x="17.9" y="4.2" width="3.2" height="16.3" rx="1.1" />
  </>
)

const featured: Partial<Record<InterfaceIconName, ReactNode>> = {
  'foto-edy': camera,
  kamera: camera,
  golos: microphone,
  nadiktovat: microphone,
  shtrihkod: barcode,
  'progress-i-sovety': progressBars,
}

export function InterfaceIcon({ name, className, alt }: { name: InterfaceIconName; className: string; alt: string }) {
  const id = useId()
  const line = `${id}-line`
  const face = `${id}-face`
  const Glyph = glyphs[name]
  const shape = featured[name]
  return (
    <svg viewBox="0 0 24 24" className={`interface-icon ${className}`} aria-hidden={alt ? undefined : true}
      aria-label={alt || undefined} role={alt ? 'img' : undefined}>
      <defs>
        <linearGradient id={line} gradientUnits="userSpaceOnUse" x1="4" y1="2" x2="15" y2="22">
          <stop stopColor="var(--interface-icon-line-top)" />
          <stop offset="1" stopColor="var(--interface-icon-line-bottom)" />
        </linearGradient>
        {shape && (
          <linearGradient id={face} gradientUnits="userSpaceOnUse" x1="5" y1="4" x2="16" y2="20">
            <stop stopColor="var(--interface-icon-face-top)" />
            <stop offset="1" stopColor="var(--interface-icon-face-bottom)" />
          </linearGradient>
        )}
      </defs>
      {shape ? (
        <g fill={`url(#${face})`} stroke={`url(#${line})`} strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round">
          {shape}
        </g>
      ) : <Glyph width={24} height={24} color={`url(#${line})`} strokeWidth={1.85} />}
    </svg>
  )
}
