package caldav

import (
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"slices"
	"strings"
)

// AttachmentBlobs returns only inline data whose hash matches its Lists parameter.
func AttachmentBlobs(calendar *Component) map[string][]byte {
	blobs := map[string][]byte{}
	if calendar == nil {
		return blobs
	}
	for _, component := range calendar.Children {
		if component.Name != "VTODO" {
			continue
		}
		for _, prop := range component.Properties {
			digest, managed := attachmentDigest(prop)
			if !managed || len(digest) != 2*sha256.Size || strings.Trim(digest, "0123456789abcdef") != "" || blobs[digest] != nil {
				continue
			}
			if body, err := base64.StdEncoding.Strict().DecodeString(strings.TrimSpace(prop.Value)); err == nil {
				sum := sha256.Sum256(body)
				if hex.EncodeToString(sum[:]) == digest {
					blobs[digest] = body
				}
			}
		}
		break
	}
	return blobs
}

func attachmentDigest(prop Property) (string, bool) {
	if prop.Name == "ATTACH" {
		if i := slices.IndexFunc(prop.Params, func(p Parameter) bool { return p.Name == "X-LISTS-SHA256" }); i >= 0 {
			return strings.Trim(prop.Params[i].Value, `"`), true
		}
	}
	return "", false
}
