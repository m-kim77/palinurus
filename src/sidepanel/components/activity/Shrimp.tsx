/** Palinurus's shrimp (from the app icon), in the colour of whoever is working. */
const BODY =
  'M36 79Q39 75 43 74L44 70L46 72L50 69L51 65L53 68L57 65L59 61L61 64L65 62L67 59L68 63L74 60L71 66L75 65Q71 74 64 80Q55 87 40 90Q37 88 36 79Z M34 79Q28 80 24 85Q23 91 30 96L38 90Q35 85 34 79Z M22 86Q17 90 16 95Q17 99 24 102L29 97Q24 94 22 86Z M15 97Q12 100 12 105Q15 109 21 108L23 103Q18 102 15 97Z M12 107Q10 111 12 114Q15 116 20 113L21 110Q15 111 12 107Z M12 115Q9 117 10 123Q12 126 17 124L16 116Z M17 116Q16 123 20 125Q24 126 26 123L20 115Z M21 114Q25 124 30 122Q35 119 29 116L23 113Z M65 65C77 44 96 35 114 35.4L114 37C94 38 78 47 68 66Z M70 68C83 56 98 49 109 50Q116 50 120 53C106 48 87 56 72 69Z';
const LEGS = 'M43 90L43 96Q41 102 36 106 M49 88L54 93Q54 101 50 108 M57 85L64 90Q67 95 65 101 M64 81L73 82Q78 86 79 92';

interface ShrimpProps {
  color: string;
  size?: number;
}

export function Shrimp({ color, size = 16 }: ShrimpProps) {
  return (
    <span className="shrimp-badge" style={{ width: size + 6, height: size + 6 }} aria-hidden="true">
      <svg width={size} height={size} viewBox="6 30 118 100">
        <path d={BODY} fill={color} />
        <path d={LEGS} fill="none" stroke={color} strokeWidth="2.8" strokeLinecap="round" strokeLinejoin="round" />
        <circle cx="65" cy="69" r="2.65" fill="#FBF6EA" />
        <circle cx="65.35" cy="68.85" r="1.5" fill="#193F52" />
      </svg>
    </span>
  );
}
