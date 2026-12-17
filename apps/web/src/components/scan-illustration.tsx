export function ScanIllustration() {
  return (
    <svg className="auth-scan" aria-hidden="true" viewBox="0 0 520 330" fill="none">
      <defs>
        <pattern id="auth-texture" width="5" height="5" patternUnits="userSpaceOnUse">
          <path d="M0 2 2 0M3 5 5 3" stroke="#51625a" strokeWidth=".85"/>
        </pattern>
        <g id="auth-stick">
          <circle r="23" fill="#101312"/>
          <circle r="19" stroke="#6f8477"/>
          <circle cy="-3" r="15" fill="#26332d"/>
          <circle cy="-3" r="11" stroke="#84988b" strokeDasharray="1 2.5"/>
        </g>
        <g id="auth-buttons" fill="#101312">
          <circle cy="-17" r="8"/>
          <circle cy="17" r="8"/>
          <circle cx="-17" r="8"/>
          <circle cx="17" r="8" stroke="#5cf593" fill="#264e36"/>
        </g>
        <g id="auth-controller" stroke="#d7e4dc" strokeWidth="1.6" strokeLinejoin="round" strokeLinecap="round">
          <path d="M32 32 39 11Q41 6 48 5L81 2Q87 2 90 15M190 15Q193 2 199 2L232 5Q239 6 241 11L248 32" fill="#28362e"/>
          <path d="M79 14Q140 23 201 14C245 6 254 36 265 76C278 124 285 171 263 182C244 192 229 174 205 140Q198 130 183 130H97Q82 130 75 140C51 174 36 192 17 182C-5 171 2 124 15 76C26 36 35 6 79 14Z" fill="#141b17"/>
          <path d="M31 57Q23 119 80 122L57 155Q23 199 11 165Q3 143 19 81ZM249 57Q257 119 200 122L223 155Q257 199 269 165Q277 143 261 81Z" fill="url(#auth-texture)" stroke="#83998b"/>
          <path d="M12 112C19 77 26 44 38 34Q50 21 75 23Q140 32 205 23Q230 21 242 34C254 44 261 77 268 112" stroke="#829488"/>
          <path d="M33 63Q32 104 74 106Q89 106 100 120H180Q191 106 206 106Q248 104 247 63" stroke="#89998f"/>
          <use href="#auth-stick" x="65" y="64"/>
          <use href="#auth-stick" x="176" y="98"/>
          <use href="#auth-buttons" x="218" y="64"/>
          <g transform="translate(105 97)">
            <circle r="24" fill="#101312" stroke="#7b9083"/>
            <path d="M-6-18H6V-6H18V6H6V18H-6V6H-18V-6H-6Z" fill="#27342c"/>
          </g>
          <rect x="101" y="49" width="13" height="6" rx="3"/>
          <rect x="166" y="49" width="13" height="6" rx="3"/>
          <circle cx="140" cy="51" r="11" fill="#1d3226" stroke="#5cf593"/>
          <path d="M136 51h8M140 47v8" stroke="#5cf593"/>
          <path d="M132 104h16" stroke="#5cf593" strokeWidth="3"/>
        </g>
      </defs>
      <g className="auth-controller">
        <use href="#auth-controller" transform="translate(17 83) scale(.96) rotate(-13 140 92)"/>
      </g>
      <g className="auth-phone">
        <g transform="translate(320 24) rotate(9 77 141)" strokeLinecap="round" strokeLinejoin="round">
          <g stroke="#bdcec4" strokeWidth="1.6" fill="#101312">
            <rect x="-4" y="53" width="6" height="16" rx="2"/>
            <rect x="-4" y="81" width="6" height="29" rx="2"/>
            <rect x="-4" y="116" width="6" height="29" rx="2"/>
            <rect x="148" y="87" width="9" height="41" rx="2"/>
            <rect width="154" height="282" rx="27" fill="#29372f"/>
            <rect x="4" width="152" height="282" rx="26"/>
            <rect x="10" y="6" width="140" height="270" rx="21" stroke="#516158" fill="#19241e"/>
            <rect x="59" y="14" width="42" height="11" rx="6" stroke="none" fill="#080b09"/>
            <circle cx="94" cy="19.5" r="2" stroke="none" fill="#34473c"/>
          </g>
          <use href="#auth-controller" transform="translate(24 85) scale(.4) rotate(-13 140 92)"/>
          <g stroke="#61f69c" strokeWidth="2.5">
            <path d="M23 89V74H38M122 74H137V89M23 155V170H38M122 170H137V155"/>
            <path d="M21 125H139" strokeWidth="1.5"/>
            <path d="M21 125H139" strokeWidth="7" opacity=".1"/>
          </g>
          <circle cx="80" cy="224" r="23" stroke="#61f69c" strokeWidth="1.5"/>
          <circle cx="80" cy="224" r="18" fill="#61f69c"/>
          <path d="m72 224 5 5 11-11" stroke="#102019" strokeWidth="3"/>
          <path d="M58 267h44" stroke="#d7e4dc" strokeWidth="3"/>
        </g>
      </g>
    </svg>
  );
}
