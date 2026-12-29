package songimport

import (
	"fmt"
	"strconv"
	"strings"
	"unicode/utf16"
	"unicode/utf8"

	"golang.org/x/text/encoding/htmlindex"
)

type ewStyle struct {
	weight, italic, family, color, highlight string
	underline, strike, decoration            bool
	halfPoints                               int
}

func (s ewStyle) attributes() map[string]any {
	a := map[string]any{}
	for k, v := range map[string]string{"fontWeight": s.weight, "fontStyle": s.italic, "fontFamily": s.family, "color": s.color, "backgroundColor": s.highlight} {
		if v != "" {
			a[k] = v
		}
	}
	if s.halfPoints > 0 {
		a["fontSizePt"] = float64(s.halfPoints) / 2
	}
	if s.decoration {
		d := []string{}
		if s.underline {
			d = append(d, "underline")
		}
		if s.strike {
			d = append(d, "line-through")
		}
		if len(d) == 0 {
			d = append(d, "none")
		}
		a["textDecoration"] = strings.Join(d, " ")
	}
	return a
}

type ewState struct {
	style                     ewStyle
	dest, align               string
	uc, cp, font              int
	marker, reference, hidden bool
	listReference             bool
	hiddenRun                 bool
	metrics                   ewMetrics
}
type ewMetrics struct{ left, right, first, before, after int }
type ewParagraph struct {
	metrics                   ewMetrics
	runs                      []ParsedSegment
	marker, reference, hidden bool
	align                     string
}

func (p ewParagraph) text() string {
	var b strings.Builder
	for _, r := range p.runs {
		b.WriteString(r.Text)
	}
	return b.String()
}

type ewReader struct {
	state             ewState
	paragraphs        []ewParagraph
	current           ewParagraph
	text              strings.Builder
	bytes             []byte
	fonts             map[int]string
	charsets          map[int]int
	warnings          *[]string
	colors            []string
	rgb               [3]int
	hasColor          bool
	version, fallback int
	high              rune
}

func (r *ewReader) flush() {
	if r.text.Len() > 0 {
		r.current.runs = append(r.current.runs, ParsedSegment{Type: "text", Text: r.text.String(), Style: r.state.style.attributes()})
		r.text.Reset()
	}
}
func (r *ewReader) paragraph() {
	if r.high != 0 {
		r.text.WriteRune(utf8.RuneError)
		r.high = 0
	}
	r.flush()
	p := r.current
	p.marker = r.state.marker
	p.metrics = r.state.metrics
	p.reference = r.state.reference || r.state.listReference
	p.hidden = r.state.hidden
	p.align = r.state.align
	r.paragraphs = append(r.paragraphs, p)
	r.current = ewParagraph{}
}
func (r *ewReader) literal(c rune) {
	if r.fallback > 0 {
		r.fallback--
		return
	}
	switch r.state.dest {
	case "fonttbl":
		if c == ';' {
			r.fonts[r.state.font] = strings.TrimSpace(r.text.String())
			r.text.Reset()
		} else {
			r.text.WriteRune(c)
		}
	case "colortbl":
		if c == ';' {
			color := ""
			if r.hasColor {
				color = fmt.Sprintf("#%02x%02x%02x", r.rgb[0], r.rgb[1], r.rgb[2])
			}
			r.colors = append(r.colors, color)
			r.rgb = [3]int{}
			r.hasColor = false
		}
	case "":
		if r.state.hiddenRun {
			return
		}
		if r.high != 0 {
			r.text.WriteRune(utf8.RuneError)
			r.high = 0
		}
		r.text.WriteRune(c)
	}
}
func (r *ewReader) flushBytes() error {
	if len(r.bytes) == 0 {
		return nil
	}
	cp := r.state.cp
	if fontCP := r.charsets[r.state.font]; fontCP != 0 {
		cp = fontCP
	}
	enc, err := htmlindex.Get(fmt.Sprintf("windows-%d", cp))
	if err != nil {
		aliases := map[int]string{932: "shift_jis", 936: "gbk", 949: "euc-kr", 950: "big5", 65001: "utf-8", 874: "windows-874"}
		enc, err = htmlindex.Get(aliases[cp])
	}
	if err != nil {
		return fmt.Errorf("unsupported RTF code page %d", cp)
	}
	decoded, err := enc.NewDecoder().Bytes(r.bytes)
	r.bytes = r.bytes[:0]
	if err != nil {
		return err
	}
	for _, c := range string(decoded) {
		r.literal(c)
	}
	return nil
}
func (r *ewReader) control(w string, n int, has bool) {
	s := &r.state
	if s.dest == "skip" {
		return
	}
	switch w {
	case "fonttbl", "colortbl":
		s.dest = w
		return
	case "stylesheet", "info", "pict", "object", "fldinst", "header", "footer", "pntext", "listtext", "generator", "listtable", "listoverridetable", "filetbl", "datastore", "themedata":
		s.dest = "skip"
		return
	}
	if s.dest == "fonttbl" {
		switch w {
		case "f":
			s.font = n
		case "fcharset":
			if cp := map[int]int{128: 932, 129: 949, 134: 936, 136: 950, 161: 1253, 162: 1254, 163: 1258, 177: 1255, 178: 1256, 186: 1257, 204: 1251, 222: 874, 238: 1250}[n]; cp != 0 {
				r.charsets[s.font] = cp
			}
		case "cpg":
			r.charsets[s.font] = n
		}
		return
	}
	if s.dest == "colortbl" {
		for i, key := range []string{"red", "green", "blue"} {
			if key == w {
				r.rgb[i] = max(0, min(255, n))
				r.hasColor = true
			}
		}
		return
	}
	enabled := !has || n != 0
	switch w {
	case "par":
		r.paragraph()
	case "line":
		r.literal('\n')
	case "tab":
		r.literal('\t')
	case "emdash":
		r.literal('—')
	case "endash":
		r.literal('–')
	case "lquote":
		r.literal('‘')
	case "rquote":
		r.literal('’')
	case "ldblquote":
		r.literal('“')
	case "rdblquote":
		r.literal('”')
	case "bullet":
		r.literal('•')
	case "sdeasyworship":
		r.version = n
		if !has {
			r.version = 1
		}
	case "sdslidemarker":
		s.marker = enabled
	case "sdlistlevel":
		s.listReference = n == -1
	case "sdewparatemplatestyle":
		s.reference = n == 102
	case "sdparawysiwghidden":
		s.hidden = enabled
	case "pard":
		s.marker = false
		s.reference = false
		s.listReference = false
		s.metrics = ewMetrics{}
		s.hidden = false
		s.align = ""
	case "ql", "qr", "qc", "qj":
		s.align = map[string]string{"ql": "left", "qr": "right", "qc": "center", "qj": "justify"}[w]
	case "li":
		s.metrics.left = n
	case "ri":
		s.metrics.right = n
	case "fi":
		s.metrics.first = n
	case "sb":
		s.metrics.before = n
	case "sa":
		s.metrics.after = n
	case "sl", "up", "dn", "super", "sub", "expnd", "expndtw":
		if n != 0 || w == "super" || w == "sub" {
			*r.warnings = appendOnce(*r.warnings, "Additional RTF typography omitted")
		}
	case "v":
		r.flush()
		s.hiddenRun = enabled
	case "plain":
		r.flush()
		s.hiddenRun = false
		s.style = ewStyle{}
		s.font = 0
	case "b":
		r.flush()
		s.style.weight = "normal"
		if enabled {
			s.style.weight = "bold"
		}
	case "i":
		r.flush()
		s.style.italic = "normal"
		if enabled {
			s.style.italic = "italic"
		}
	case "ul", "ulnone":
		r.flush()
		s.style.decoration = true
		s.style.underline = w == "ul" && enabled
	case "strike":
		r.flush()
		s.style.decoration = true
		s.style.strike = enabled
	case "f":
		r.flush()
		s.font = n
		s.style.family = r.fonts[n]
	case "fs":
		r.flush()
		s.style.halfPoints = n
	case "cf", "highlight":
		r.flush()
		if n >= 0 && n < len(r.colors) {
			if w == "cf" {
				s.style.color = r.colors[n]
			} else {
				s.style.highlight = r.colors[n]
			}
		}
	case "ansicpg":
		s.cp = n
	case "uc":
		s.uc = max(0, min(n, 255))
	case "u":
		if s.hiddenRun {
			r.fallback = s.uc
			return
		}
		v := rune(uint16(n))
		r.fallback = 0
		if v >= 0xd800 && v <= 0xdbff {
			if r.high != 0 {
				r.text.WriteRune(utf8.RuneError)
			}
			r.high = v
		} else if v >= 0xdc00 && v <= 0xdfff && r.high != 0 {
			r.text.WriteRune(utf16.DecodeRune(r.high, v))
			r.high = 0
		} else {
			r.literal(v)
		}
		r.fallback = s.uc
	}
}
func ewLetter(c byte) bool { return c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' }
func readEWRTF(raw string, warnings *[]string) ([]ewParagraph, int, error) {
	raw = strings.TrimSpace(raw)
	if len(raw) > 2<<20 || !strings.HasPrefix(raw, `{\rtf`) {
		return nil, 0, fmt.Errorf("unsupported or oversized lyric document")
	}
	r := ewReader{state: ewState{uc: 1, cp: 1252}, charsets: map[int]int{}, warnings: warnings, fonts: map[int]string{}}
	var stack []ewState
	tokens := 0
	for i := 0; i < len(raw); {
		tokens++
		if tokens > 500000 || len(r.paragraphs) > 8192 || len(r.current.runs) > 8192 {
			return nil, 0, fmt.Errorf("RTF token limit exceeded")
		}
		c := raw[i]
		i++
		if c == '\\' && i < len(raw) && raw[i] == '\'' {
			if i+3 > len(raw) {
				return nil, 0, fmt.Errorf("incomplete RTF hex escape")
			}
			n, e := strconv.ParseUint(raw[i+1:i+3], 16, 8)
			if e != nil {
				return nil, 0, e
			}
			if r.fallback > 0 {
				r.fallback--
			} else if r.state.dest != "skip" {
				r.bytes = append(r.bytes, byte(n))
			}
			i += 3
			continue
		}
		if c >= 128 {
			v, size := utf8.DecodeRuneInString(raw[i-1:])
			if size == 1 {
				if r.fallback > 0 {
					r.fallback--
				} else if r.state.dest != "skip" {
					r.bytes = append(r.bytes, c)
				}
				continue
			}
			if err := r.flushBytes(); err != nil {
				return nil, 0, err
			}
			r.literal(v)
			i += size - 1
			continue
		}
		if err := r.flushBytes(); err != nil {
			return nil, 0, err
		}
		switch c {
		case '{':
			r.fallback = 0
			if len(stack) >= 128 {
				return nil, 0, fmt.Errorf("RTF nesting limit exceeded")
			}
			if r.state.dest == "" {
				r.flush()
			}
			stack = append(stack, r.state)
		case '}':
			r.fallback = 0
			if len(stack) == 1 && r.high != 0 {
				r.text.WriteRune(utf8.RuneError)
				r.high = 0
			}
			if len(stack) == 0 {
				return nil, 0, fmt.Errorf("unexpected RTF closing brace")
			}
			if r.state.dest == "" {
				r.flush()
			} else if r.state.dest == "fonttbl" {
				r.text.Reset()
			}
			if len(stack) == 1 {
				if i != len(raw) {
					return nil, 0, fmt.Errorf("trailing RTF data")
				}
				if len(r.current.runs) > 0 {
					r.paragraph()
				}
			}
			r.state = stack[len(stack)-1]
			stack = stack[:len(stack)-1]
		case '\r', '\n':
		case '\\':
			if i == len(raw) {
				return nil, 0, fmt.Errorf("unfinished RTF control")
			}
			start := i
			for i < len(raw) && ewLetter(raw[i]) {
				i++
			}
			if start == i {
				sym := raw[i]
				i++
				switch sym {
				case '*':
					r.state.dest = "skip"
				case '~':
					r.literal('\u00a0')
				case '_':
					r.literal('‑')
				case '{', '}', '\\':
					r.literal(rune(sym))
				}
				continue
			}
			word := raw[start:i]
			start = i
			if i+1 < len(raw) && raw[i] == '-' && raw[i+1] >= '0' && raw[i+1] <= '9' {
				i++
			}
			for i < len(raw) && raw[i] >= '0' && raw[i] <= '9' {
				i++
			}
			n := 0
			has := i > start
			if has {
				var e error
				n, e = strconv.Atoi(raw[start:i])
				if e != nil {
					return nil, 0, e
				}
			}
			if i < len(raw) && raw[i] == ' ' {
				i++
			}
			if word == "bin" {
				if !has || n < 0 || n > len(raw)-i {
					return nil, 0, fmt.Errorf("invalid RTF binary length")
				}
				i += n
				continue
			}
			r.control(word, n, has)
		default:
			if c < 128 {
				r.literal(rune(c))
			} else {
				v, size := utf8.DecodeRuneInString(raw[i-1:])
				if size == 1 {
					r.bytes = append(r.bytes, c)
				} else {
					r.literal(v)
					i += size - 1
				}
			}
		}
	}
	// The bundled EW7 library contains a complete paragraph group with only
	// the final document brace missing. Recover solely at a complete boundary.
	if len(stack) == 1 && strings.HasSuffix(raw, "}") && r.state.dest == "" && len(r.paragraphs) > 0 && len(r.current.runs) == 0 && r.text.Len() == 0 {
		*warnings = append(*warnings, "Recovered missing final RTF document brace")
	} else if len(stack) != 0 {
		return nil, 0, fmt.Errorf("unclosed RTF group")
	}
	return r.paragraphs, r.version, nil
}
