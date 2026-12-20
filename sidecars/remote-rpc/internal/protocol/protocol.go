// Package protocol defines the public, versioned message set exchanged between
// the phone PWA and the desktop sidecar over a reliable ordered WebRTC data
// channel. It is deliberately separate from the private JSON-RPC contract
// between the sidecar and the Electron main process.
package protocol

import (
	"bytes"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"sort"
	"strings"
	"unicode/utf8"

	"golang.org/x/image/webp"
)

// Version is the only protocol version this build speaks.
const Version = 1

// Bounds applied to untrusted input and to outbound snapshots.
const (
	MaxInboundBytes     = 2048
	MaxSnapshotBytes    = 96 * 1024
	MaxItems            = 300
	MaxNameRunes        = 80
	MaxTextRunes        = 160
	MaxIDLength         = 64
	MaxRequestIDLen     = 64
	MaxThumbBytes       = 24 * 1024 // one WebP thumbnail
	MaxThumbWidth       = 384
	MaxThumbHeight      = 216
	MaxResultBytes      = 96 * 1024  // one lookup frame, including the envelope
	MaxScriptureBytes   = 256 * 1024 // one complete chapter or Scripture slide list
	scripturePartBytes  = 48 * 1024  // 64 KiB as base64
	maxLiveContentBytes = 44 * 1024  // both live fields share one state frame
	MaxSlideCount       = 200
	MaxSlideLabel       = 48
	MaxSlideText        = 1500
	MaxVersionLen       = 32
	MaxBookRunes        = 64
	MaxChapter          = 200
	MaxVerse            = 200
	MaxVerses           = 24
)

// Message types.
const (
	TypeHello        = "hello"
	TypePing         = "ping"
	TypePong         = "pong"
	TypeSnapshot     = "schedule.snapshot"
	TypeState        = "presentation.state"
	TypeSelect       = "schedule.select"
	TypeDisplay      = "presentation.display"
	TypeStop         = "presentation.stop"
	TypeThumbnailGet = "thumbnail.get"
	TypeThumbnail    = "thumbnail"
	TypeBible        = "bible"
	TypeBibleResult  = "bible.result"
	TypeSlides       = "slides"
	TypeSlidesResult = "slides.result"
	TypeAck          = "ack"
	TypeError        = "error"

	CapabilitySelect      = "schedule.select"
	CapabilityShow        = "presentation.display"
	CapabilityStop        = "presentation.stop"
	CapabilityThumbs      = "thumbnails"
	CapabilitySlideThumbs = "slideThumbnails"
	CapabilityBible       = "bible"
	CapabilitySlides      = "slides"
)

// Operations of the Bible tab. The first three only read; the rest change what
// is on the audience screen.
const (
	BibleVersions = "versions"
	BibleBooks    = "books"
	BibleChapter  = "chapter"
	BiblePresent  = "present"
	BibleStep     = "step"
	BibleStop     = "stop"
)

// Operations for slide listing, stepping, and direct slide selection.
const (
	SlidesList   = "list"
	SlidesStep   = "step"
	SlidesSelect = "select"
)

// Error codes returned to the phone.
const (
	CodeBadRequest           = "bad_request"
	CodeStaleSchedule        = "stale_schedule"
	CodeNotFound             = "not_found"
	CodeNotDisplay           = "not_displayable"
	CodeNotLive              = "not_live"
	CodeNoMore               = "no_more"
	CodeRateLimited          = "rate_limited"
	CodeBusy                 = "busy"
	CodeUnavailable          = "unavailable"
	CodeScriptureUnavailable = "scripture_unavailable"
	CodeUnauthorized         = "unauthorized"
	CodeConfirmation         = "confirmation_pending"
)

// Item kinds exposed to the phone. Every kind except sections and unknown
// items can be shown when it is playable.
const (
	KindSong      = "song"
	KindScripture = "scripture"
	KindAudio     = "audio"
	KindVideo     = "video"
	KindImage     = "image"
	KindSlides    = "slides"
	KindSection   = "section"
	KindOther     = "other"
)

// Item is one schedule entry as shown on the phone. Thumb is an opaque token
// for a WebP image the phone may fetch. Text holds a one-line content preview.
type Item struct {
	ID          string `json:"id"`
	Kind        string `json:"kind"`
	Name        string `json:"name"`
	Displayable bool   `json:"displayable"`
	Thumb       string `json:"thumb,omitempty"`
	Text        string `json:"text,omitempty"`
}

func displayableKind(kind string) bool {
	switch kind {
	case KindSong, KindScripture, KindAudio, KindVideo, KindImage, KindSlides:
		return true
	}
	return false
}

// Client is a validated phone-to-desktop message.
type Client struct {
	SnapshotToken       string
	Type                string
	RequestID           string
	ItemID              string
	ScheduleRevision    int64
	HasScheduleRevision bool

	// Bible tab and slides requests.
	Op        string
	Version   string
	Book      string
	Chapter   int
	Verses    []int
	Direction int
	Index     int
}

type clientWire struct {
	SnapshotToken    string  `json:"snapshotToken"`
	V                *int    `json:"v"`
	Type             string  `json:"type"`
	RequestID        string  `json:"requestId"`
	ItemID           string  `json:"itemId"`
	ScheduleRevision *int64  `json:"scheduleRevision"`
	Client           *string `json:"client"`
	Op               string  `json:"op"`
	Version          string  `json:"version"`
	Book             string  `json:"book"`
	Chapter          *int    `json:"chapter"`
	Verses           []int   `json:"verses"`
	Direction        *int    `json:"direction"`
	Index            *int    `json:"index"`
}

func (w clientWire) hasBibleFields() bool {
	return w.Op != "" || w.Version != "" || w.Book != "" || w.Chapter != nil || w.Verses != nil || w.Direction != nil
}

func validVersion(s string) bool {
	if s == "" || len(s) > MaxVersionLen {
		return false
	}
	for i, r := range s {
		switch {
		case r >= 'a' && r <= 'z', r >= 'A' && r <= 'Z', r >= '0' && r <= '9':
		case i > 0 && (r == ' ' || r == '_' || r == '.' || r == '+' || r == ':' || r == '-'):
		default:
			return false
		}
	}
	return true
}

func validBook(s string) bool {
	s = strings.TrimSpace(s)
	if s == "" || utf8.RuneCountInString(s) > MaxBookRunes {
		return false
	}
	for _, r := range s {
		switch {
		case r < 0x20, r >= 0x7f && r < 0xa0, r == '<', r == '>', r == utf8.RuneError:
			return false
		case r >= 0x200b && r <= 0x200f, r >= 0x202a && r <= 0x202e, r >= 0x2066 && r <= 0x2069, r == 0xfeff:
			return false
		}
	}
	return true
}

func parseBible(w clientWire, c *Client) error {
	if c.RequestID == "" {
		return errors.New("requestId required")
	}
	if w.ScheduleRevision != nil {
		return errors.New("unexpected fields")
	}
	c.Op = w.Op
	needVersion, needBook, needVerses := false, false, false
	switch w.Op {
	case BibleVersions, BibleStop:
	case BibleBooks:
		needVersion = true
	case BibleChapter:
		needVersion, needBook = true, true
	case BiblePresent:
		needVersion, needBook, needVerses = true, true, true
	case BibleStep:
		if w.Direction == nil || (*w.Direction != 1 && *w.Direction != -1) {
			return errors.New("invalid direction")
		}
		c.Direction = *w.Direction
		if w.ItemID != "" && !ValidID(w.ItemID) {
			return errors.New("invalid itemId")
		}
		c.ItemID = w.ItemID
	default:
		return errors.New("unknown operation")
	}
	if w.Op != BibleStep && w.ItemID != "" {
		return errors.New("unexpected fields")
	}
	if w.Op != BibleStep && w.Direction != nil {
		return errors.New("unexpected fields")
	}
	if needVersion {
		if !validVersion(w.Version) {
			return errors.New("invalid version")
		}
		c.Version = w.Version
	} else if w.Version != "" {
		return errors.New("unexpected fields")
	}
	if needBook {
		if !validBook(w.Book) {
			return errors.New("invalid book")
		}
		if w.Chapter == nil || *w.Chapter < 1 || *w.Chapter > MaxChapter {
			return errors.New("invalid chapter")
		}
		c.Book = strings.TrimSpace(w.Book)
		c.Chapter = *w.Chapter
	} else if w.Book != "" || w.Chapter != nil {
		return errors.New("unexpected fields")
	}
	if needVerses {
		if len(w.Verses) < 1 || len(w.Verses) > MaxVerses {
			return errors.New("invalid verses")
		}
		seen := map[int]bool{}
		for _, v := range w.Verses {
			if v < 1 || v > MaxVerse {
				return errors.New("invalid verses")
			}
			if !seen[v] {
				seen[v] = true
				c.Verses = append(c.Verses, v)
			}
		}
		sort.Ints(c.Verses)
	} else if w.Verses != nil {
		return errors.New("unexpected fields")
	}
	return nil
}

// IsBibleQuery reports whether a Bible operation only reads.
func IsBibleQuery(op string) bool {
	return op == BibleVersions || op == BibleBooks || op == BibleChapter
}

// IsSlidesQuery reports whether a slides operation only reads.
func IsSlidesQuery(op string) bool {
	return op == SlidesList
}

func parseSlides(w clientWire, c *Client) error {
	if c.RequestID == "" {
		return errors.New("requestId required")
	}
	if w.Version != "" || w.Book != "" || w.Chapter != nil || w.Verses != nil {
		return errors.New("unexpected fields")
	}
	if w.ItemID != "" && !ValidID(w.ItemID) {
		return errors.New("invalid itemId")
	}
	c.ItemID = w.ItemID
	c.Op = w.Op
	switch w.Op {
	case SlidesList:
		if w.Direction != nil || w.Index != nil || w.ScheduleRevision != nil {
			return errors.New("unexpected fields")
		}
	case SlidesStep:
		if w.Index != nil || w.ScheduleRevision != nil {
			return errors.New("unexpected fields")
		}
		if w.Direction == nil || (*w.Direction != 1 && *w.Direction != -1) {
			return errors.New("invalid direction")
		}
		c.Direction = *w.Direction
	case SlidesSelect:
		if w.Direction != nil {
			return errors.New("unexpected fields")
		}
		if w.Index == nil || *w.Index < 0 || *w.Index >= MaxSlideCount {
			return errors.New("invalid slide index")
		}
		c.Index = *w.Index
		if w.ScheduleRevision != nil {
			if *w.ScheduleRevision < 0 {
				return errors.New("invalid scheduleRevision")
			}
			c.ScheduleRevision = *w.ScheduleRevision
			c.HasScheduleRevision = true
		}
	default:
		return errors.New("unknown operation")
	}
	return nil
}

func validToken(s string, max int) bool {
	if s == "" || len(s) > max {
		return false
	}
	for _, r := range s {
		switch {
		case r >= 'a' && r <= 'z', r >= 'A' && r <= 'Z', r >= '0' && r <= '9':
		case r == '_' || r == '-' || r == '.' || r == ':':
		default:
			return false
		}
	}
	return true
}

// ValidID reports whether s is acceptable as an item or request identifier.
func ValidID(s string) bool { return validToken(s, MaxIDLength) }

// ParseClient strictly validates one inbound data channel message. Unknown
// fields, wrong versions, oversized input and malformed identifiers are rejected.
func ParseClient(raw []byte) (Client, error) {
	if len(raw) == 0 || len(raw) > MaxInboundBytes {
		return Client{}, errors.New("message size out of bounds")
	}
	var w clientWire
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&w); err != nil {
		return Client{}, errors.New("malformed message")
	}
	if dec.More() {
		return Client{}, errors.New("trailing data")
	}
	if w.V == nil || *w.V != Version {
		return Client{}, errors.New("unsupported protocol version")
	}
	c := Client{Type: w.Type, RequestID: w.RequestID}
	if w.SnapshotToken != "" {
		if w.Type != TypeHello || len(w.SnapshotToken) != 32 {
			return Client{}, errors.New("invalid snapshot token")
		}
		if _, err := hex.DecodeString(w.SnapshotToken); err != nil {
			return Client{}, errors.New("invalid snapshot token")
		}
		c.SnapshotToken = w.SnapshotToken
	}
	if c.RequestID != "" && !validToken(c.RequestID, MaxRequestIDLen) {
		return Client{}, errors.New("invalid requestId")
	}
	if w.Type != TypeBible && w.Type != TypeSlides && w.hasBibleFields() {
		return Client{}, errors.New("unexpected fields")
	}
	if w.Type != TypeSlides && w.Type != TypeThumbnailGet && w.Index != nil {
		return Client{}, errors.New("unexpected fields")
	}
	switch w.Type {
	case TypeHello, TypePing:
		if w.ItemID != "" || w.ScheduleRevision != nil {
			return Client{}, errors.New("unexpected fields")
		}
	case TypeThumbnailGet:
		if w.Index != nil {
			if *w.Index < 0 || *w.Index >= MaxSlideCount {
				return Client{}, errors.New("invalid thumbnail index")
			}
			c.Index = *w.Index
		}
		if c.RequestID == "" {
			return Client{}, errors.New("requestId required")
		}
		if !ValidID(w.ItemID) || w.ScheduleRevision != nil {
			return Client{}, errors.New("invalid itemId")
		}
		c.ItemID = w.ItemID
	case TypeBible:
		if err := parseBible(w, &c); err != nil {
			return Client{}, err
		}
	case TypeSlides:
		if err := parseSlides(w, &c); err != nil {
			return Client{}, err
		}
	case TypeSelect, TypeDisplay, TypeStop:
		if c.RequestID == "" {
			return Client{}, errors.New("requestId required")
		}
		if !ValidID(w.ItemID) {
			return Client{}, errors.New("invalid itemId")
		}
		if w.ScheduleRevision == nil || *w.ScheduleRevision < 0 {
			return Client{}, errors.New("invalid scheduleRevision")
		}
		c.ItemID = w.ItemID
		c.ScheduleRevision = *w.ScheduleRevision
	default:
		return Client{}, errors.New("unknown message type")
	}
	return c, nil
}

// SanitizeName trims control characters and bounds length by rune count.
func SanitizeName(s string) string {
	s = strings.Map(func(r rune) rune {
		switch {
		case r < 0x20, r == 0x7f, r == utf8.RuneError, r >= 0x80 && r < 0xa0:
			return -1
		case r >= 0x200b && r <= 0x200f, r >= 0x202a && r <= 0x202e, r >= 0x2066 && r <= 0x2069, r == 0xfeff:
			return -1 // zero-width and bidi controls can spoof names
		}
		return r
	}, s)
	s = strings.TrimSpace(s)
	if utf8.RuneCountInString(s) > MaxNameRunes {
		runes := []rune(s)
		s = string(runes[:MaxNameRunes])
	}
	return s
}

// ValidateItems checks and normalizes items received from the main process.
func ValidateItems(items []Item) ([]Item, error) {
	if len(items) > MaxItems {
		return nil, errors.New("too many schedule items")
	}
	seen := make(map[string]struct{}, len(items))
	out := make([]Item, 0, len(items))
	for _, it := range items {
		if !ValidID(it.ID) {
			return nil, errors.New("invalid item id")
		}
		if _, dup := seen[it.ID]; dup {
			return nil, errors.New("duplicate item id")
		}
		seen[it.ID] = struct{}{}
		switch it.Kind {
		case KindSong, KindScripture, KindAudio, KindVideo, KindImage, KindSlides, KindSection, KindOther:
		default:
			return nil, errors.New("invalid item kind")
		}
		it.Name = SanitizeName(it.Name)
		// Sections and unknown items are never shown remotely.
		it.Displayable = it.Displayable && displayableKind(it.Kind)
		if it.Thumb != "" && (!validThumb(it.Thumb) || (it.Kind != KindImage && it.Kind != KindVideo && it.Kind != KindSlides)) {
			return nil, errors.New("invalid thumbnail token")
		}
		if it.Kind == KindSong || it.Kind == KindSlides {
			it.Text = sanitizeLine(it.Text, MaxTextRunes)
		} else {
			it.Text = ""
		}
		out = append(out, it)
	}
	return out, nil
}

func validThumb(s string) bool {
	if len(s) != 16 {
		return false
	}
	for _, r := range s {
		if !(r >= '0' && r <= '9' || r >= 'a' && r <= 'f') {
			return false
		}
	}
	return true
}

// sanitizeLine makes one line of untrusted text safe to show: whitespace runs
// collapse and control, bidi and zero-width characters are removed.
func sanitizeLine(s string, max int) string {
	s = strings.Map(func(r rune) rune {
		switch {
		case r == '\n' || r == '\r' || r == '\t':
			return ' '
		case r < 0x20, r == 0x7f, r == utf8.RuneError, r >= 0x80 && r < 0xa0:
			return -1
		case r >= 0x200b && r <= 0x200f, r >= 0x202a && r <= 0x202e, r >= 0x2066 && r <= 0x2069, r == 0xfeff:
			return -1
		}
		return r
	}, s)
	s = strings.Join(strings.Fields(s), " ")
	if utf8.RuneCountInString(s) > max {
		s = string([]rune(s)[:max])
	}
	return s
}

// Scripture is the verse that is on the audience screen right now.
type Scripture struct {
	Source          string `json:"source"` // "schedule" or "bible"
	ItemID          string `json:"itemId"`
	Reference       string `json:"reference"`
	Version         string `json:"version"`
	Text            string `json:"text"`
	Credit          string `json:"credit,omitempty"`
	TextUnavailable bool   `json:"textUnavailable,omitempty"`
	Index           int    `json:"index"`
	Count           int    `json:"count"`
	CanPrev         bool   `json:"canPrev"`
	CanNext         bool   `json:"canNext"`
}

func sanitizeMultiline(s string, max int) string {
	out := strings.TrimSpace(strings.Map(func(r rune) rune {
		switch {
		case r == '\n':
			return r
		case r < 0x20, r == 0x7f, r == utf8.RuneError, r >= 0x80 && r < 0xa0:
			return -1
		case r >= 0x200b && r <= 0x200f, r >= 0x202a && r <= 0x202e, r >= 0x2066 && r <= 0x2069, r == 0xfeff:
			return -1
		}
		return r
	}, s))
	if utf8.RuneCountInString(out) > max {
		out = string([]rune(out)[:max])
	}
	return out
}

// Never rewrite Scripture or a publisher notice. Keep navigation available
// when the complete text and credit cannot be sent safely in the live state.
func liveContent(text, credit string, unavailable bool) (string, string, bool) {
	if !unavailable && len(text)+len(credit) <= maxLiveContentBytes &&
		!strings.ContainsFunc(text, unsafeScriptureRune) && !strings.ContainsFunc(credit, unsafeScriptureRune) &&
		len(mustMarshal([]string{text, credit})) <= maxLiveContentBytes {
		return text, credit, false
	}
	return "", "", true
}

func unsafeScriptureRune(r rune) bool {
	return (r < 0x20 && r != '\n' && r != '\r' && r != '\t') || r >= 0x7f && r <= 0x9f ||
		r >= 0x202a && r <= 0x202e || r == utf8.RuneError
}

// ValidateScripture bounds and normalizes the live scripture from main. A nil
// result means no scripture is live.
func ValidateScripture(sc *Scripture) (*Scripture, error) {
	if sc == nil {
		return nil, nil
	}
	if sc.Source != "schedule" && sc.Source != "bible" {
		return nil, errors.New("invalid scripture source")
	}
	if sc.ItemID != "" && !ValidID(sc.ItemID) {
		return nil, errors.New("invalid scripture item id")
	}
	out := *sc
	out.Reference = SanitizeName(sc.Reference)
	out.Version = SanitizeName(sc.Version)
	out.Text, out.Credit, out.TextUnavailable = liveContent(sc.Text, sc.Credit, sc.TextUnavailable)
	if out.Count < 0 || out.Count > 500 || out.Index < 0 || out.Index > 500 {
		return nil, errors.New("invalid scripture position")
	}
	if out.Reference == "" && out.Text == "" && !out.TextUnavailable {
		return nil, nil
	}
	return &out, nil
}

// Slides describes the currently live presentation's active slide and bounds.
type Slides struct {
	Source          string `json:"source"` // "schedule" or "bible"
	ItemID          string `json:"itemId"`
	Kind            string `json:"kind"` // "song", "slides", "scripture"
	Title           string `json:"title"`
	Label           string `json:"label"`
	Text            string `json:"text"`
	Credit          string `json:"credit,omitempty"`
	TextUnavailable bool   `json:"textUnavailable,omitempty"`
	Index           int    `json:"index"`
	Count           int    `json:"count"`
	CanPrev         bool   `json:"canPrev"`
	CanNext         bool   `json:"canNext"`
}

// ValidateSlides bounds and normalizes the live slide state from main.
func ValidateSlides(sl *Slides) (*Slides, error) {
	if sl == nil {
		return nil, nil
	}
	if sl.Source != "schedule" && sl.Source != "bible" {
		return nil, errors.New("invalid slides source")
	}
	if sl.Kind != KindSong && sl.Kind != KindSlides && sl.Kind != KindScripture {
		return nil, errors.New("invalid slides kind")
	}
	if sl.ItemID != "" && !ValidID(sl.ItemID) {
		return nil, errors.New("invalid slides item id")
	}
	out := *sl
	out.Title = SanitizeName(sl.Title)
	out.Label = sanitizeLine(sl.Label, MaxSlideLabel)
	if sl.Kind == KindScripture {
		out.Text, out.Credit, out.TextUnavailable = liveContent(sl.Text, sl.Credit, sl.TextUnavailable)
	} else {
		out.Text = sanitizeMultiline(sl.Text, MaxSlideText)
		out.Credit, out.TextUnavailable = "", false
	}
	if out.Count < 1 || out.Count > MaxSlideCount || out.Index < 0 || out.Index >= out.Count {
		return nil, errors.New("invalid slides position")
	}
	if out.Title == "" && out.Label == "" && out.Text == "" && !out.TextUnavailable {
		return nil, nil
	}
	return &out, nil
}

// Outbound message constructors. Each returns marshalled JSON.

type envelope struct {
	V    int    `json:"v"`
	Type string `json:"type"`
}

type helloMsg struct {
	envelope
	RequestID    string   `json:"requestId,omitempty"`
	Capabilities []string `json:"capabilities"`
}

// Hello answers a client hello.
func Hello(requestID string) []byte {
	return mustMarshal(helloMsg{envelope{Version, TypeHello}, requestID, []string{
		CapabilitySelect, CapabilityShow, CapabilityStop, CapabilityThumbs,
		CapabilityBible, CapabilitySlides, CapabilitySlideThumbs,
	}})
}

type snapshotMsg struct {
	SnapshotToken string `json:"snapshotToken,omitempty"`
	envelope
	Revision  int64  `json:"revision"`
	Items     []Item `json:"items"`
	Truncated bool   `json:"truncated,omitempty"`
}

// Snapshot builds a schedule snapshot, dropping trailing items until it fits
// within MaxSnapshotBytes and flagging truncation.
func Snapshot(revision int64, items []Item) (frame []byte, token string) {
	if items == nil {
		items = []Item{}
	}
	msg := snapshotMsg{envelope: envelope{Version, TypeSnapshot}, Revision: revision, Items: items}
	for {
		b := mustMarshal(msg)
		// Reserve the JSON field before deciding where to truncate.
		if len(b)+len(`,"snapshotToken":""`)+32 <= MaxSnapshotBytes {
			hash := sha256.Sum256(b)
			msg.SnapshotToken = hex.EncodeToString(hash[:16])
			return mustMarshal(msg), msg.SnapshotToken
		}
		msg.Items = msg.Items[:len(msg.Items)*3/4]
		msg.Truncated = true
	}
}

// SnapshotCurrent confirms the exact schedule the phone offered to reuse.
func SnapshotCurrent(token string) []byte {
	return mustMarshal(struct {
		envelope
		SnapshotToken string `json:"snapshotToken"`
	}{envelope{Version, "schedule.current"}, token})
}

type stateMsg struct {
	envelope
	Revision       int64      `json:"revision"`
	ScheduleRev    int64      `json:"scheduleRevision"`
	SelectedItemID string     `json:"selectedItemId"`
	LiveItemID     string     `json:"liveItemId"`
	Scripture      *Scripture `json:"scripture"`
	Slides         *Slides    `json:"slides"`
}

// State reports authoritative selection, the live item and the live scripture/slides.
func State(revision, scheduleRevision int64, selectedID, liveID string, scripture *Scripture, slides *Slides) []byte {
	return mustMarshal(stateMsg{envelope{Version, TypeState}, revision, scheduleRevision, selectedID, liveID, scripture, slides})
}

type thumbnailMsg struct {
	envelope
	RequestID string `json:"requestId"`
	ItemID    string `json:"itemId"`
	Thumb     string `json:"thumb"`
	MIME      string `json:"mime"`
}

// Thumbnail builds a single binary frame with a JSON header, LF and the WebP.
func Thumbnail(req Client, thumb string, data []byte) []byte {
	if !ValidID(req.RequestID) || !ValidID(req.ItemID) || !validThumb(thumb) || !ValidThumbnail(data) {
		return nil
	}
	header := mustMarshal(thumbnailMsg{envelope{Version, TypeThumbnail}, req.RequestID, req.ItemID, thumb, "image/webp"})
	return append(append(header, '\n'), data...)
}

// ValidThumbnail bounds the renderer's output without decompressing its pixels.
func ValidThumbnail(data []byte) bool {
	if len(data) < 20 || len(data) > MaxThumbBytes ||
		uint64(binary.LittleEndian.Uint32(data[4:8])) != uint64(len(data)-8) ||
		(string(data[12:16]) != "VP8 " && string(data[12:16]) != "VP8L") {
		return false
	}
	// Both Rust encoders emit a single image chunk with even-byte padding.
	size := uint64(binary.LittleEndian.Uint32(data[16:20]))
	if 20+size+size%2 != uint64(len(data)) {
		return false
	}
	cfg, err := webp.DecodeConfig(bytes.NewReader(data))
	return err == nil && cfg.Width > 0 && cfg.Width <= MaxThumbWidth && cfg.Height > 0 && cfg.Height <= MaxThumbHeight
}

type lookupResult struct {
	envelope
	RequestID string          `json:"requestId"`
	Op        string          `json:"op"`
	Data      json.RawMessage `json:"data"`
}

type scripturePart struct {
	envelope
	RequestID string `json:"requestId"`
	Op        string `json:"op"`
	Index     int    `json:"index"`
	Count     int    `json:"count"`
	Data      []byte `json:"data"`
}

// LookupFrames keeps the usual one-frame reply when it fits. Larger Scripture
// replies carry the original JSON bytes on the ordered data channel. A part
// is never a usable result, even for clients unaware of the extension.
func LookupFrames(requestID, resultType, op string, data json.RawMessage) [][]byte {
	if len(data) == 0 || len(data) > MaxScriptureBytes || !utf8.Valid(data) || !json.Valid(data) {
		return nil
	}
	if len(data) <= MaxResultBytes {
		frame := mustMarshal(lookupResult{envelope{Version, resultType}, requestID, op, data})
		if len(frame) <= MaxResultBytes {
			return [][]byte{frame}
		}
	}
	if resultType == TypeSlidesResult && op == SlidesList {
		var info struct {
			Kind string `json:"kind"`
		}
		if json.Unmarshal(data, &info) != nil || info.Kind != KindScripture {
			return nil
		}
	} else if resultType != TypeBibleResult || op != BibleChapter {
		return nil
	}
	count := (len(data) + scripturePartBytes - 1) / scripturePartBytes
	frames := make([][]byte, count)
	for i := range frames {
		part := data[i*scripturePartBytes : min(len(data), (i+1)*scripturePartBytes)]
		frames[i] = mustMarshal(scripturePart{envelope{Version, "scripture.part"}, requestID, op, i, count, part})
	}
	return frames
}

type ackMsg struct {
	envelope
	RequestID string `json:"requestId"`
	OK        bool   `json:"ok"`
}

// Ack confirms successful execution (not mere receipt) of a request.
func Ack(requestID string) []byte {
	return mustMarshal(ackMsg{envelope{Version, TypeAck}, requestID, true})
}

type errorMsg struct {
	envelope
	RequestID string `json:"requestId,omitempty"`
	Code      string `json:"code"`
	Message   string `json:"message"`
}

// Error reports a rejected request with a stable code.
func Error(requestID, code, message string) []byte {
	return mustMarshal(errorMsg{envelope{Version, TypeError}, requestID, code, message})
}

// Pong answers ping.
func Pong(requestID string) []byte {
	return mustMarshal(helloLike{envelope{Version, TypePong}, requestID})
}

type helloLike struct {
	envelope
	RequestID string `json:"requestId,omitempty"`
}

func mustMarshal(v any) []byte {
	b, err := json.Marshal(v)
	if err != nil {
		// All inputs are plain data; this cannot happen in practice.
		panic(err)
	}
	return b
}
