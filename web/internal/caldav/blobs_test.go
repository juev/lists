package caldav

import (
	"crypto/sha256"
	"encoding/base64"
	"fmt"
	"testing"
)

func TestCalDAVBlobsVerifyManagedContent(t *testing.T) {
	const plain = "CalDAV content fixture"
	sha := fmt.Sprintf("%x", sha256.Sum256([]byte(plain)))
	other := fmt.Sprintf("%x", sha256.Sum256([]byte("other")))
	encoded := base64.StdEncoding.EncodeToString([]byte(plain))
	calendar, err := ParseCalendar("BEGIN:VCALENDAR\nBEGIN:VTODO\nUID:one\n" +
		"ATTACH;ENCODING=BASE64;VALUE=BINARY;X-LISTS-SHA256=" + sha + ":" + encoded + "\n" +
		"ATTACH;X-LISTS-SHA256=" + other + ":" + encoded + "\n" +
		"ATTACH;X-LISTS-SHA256=" + other + ":not base64\nATTACH:https://example.com/keep.pdf\n" +
		"END:VTODO\nEND:VCALENDAR\n")
	if err != nil {
		t.Fatal(err)
	}
	blobs := AttachmentBlobs(calendar)
	if len(blobs) != 1 || string(blobs[sha]) != plain {
		t.Fatalf("unexpected verified attachments: %+v", blobs)
	}
}
