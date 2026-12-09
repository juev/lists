package main

import (
	"errors"
	"io/fs"
	"os"
)

// errPinnedReplaced reports a digest name that was a regular file when its
// directory entry was checked and a different regular file when it was opened.
// Another upload withdrew and republished the name in the window between the
// two calls, which is ordinary churn in a shared blobs directory: the caller
// looks at the name again instead of answering a storage failure. It is never
// raised for a link, a special file or a byte-level mismatch; those stay
// refusals, because no legitimate writer of this store produces them.
var errPinnedReplaced = errors.New("attachment blob entry changed between look and open")

// pinnedEntryConflict compares the opened descriptor with the directory entry
// that was checked before the open. A link or a special file on either side is
// refused from its metadata, exactly as before. Two regular files whose
// identity differs mean the name changed in flight and may be looked at again;
// the caller never adopts the opened file on this answer alone.
//
// This comparison alone is not enough: os.Root resolves in-root links, so the
// descriptor can be a regular target while the name is now a link. The type of
// the currently visible entry is established separately by pinnedVisibleEntry
// after the open.
func pinnedEntryConflict(entry, opened os.FileInfo) error {
	switch {
	case entry.Mode()&fs.ModeSymlink != 0 || !entry.Mode().IsRegular():
		return fs.ErrInvalid
	case opened.Mode()&fs.ModeSymlink != 0 || !opened.Mode().IsRegular():
		return fs.ErrInvalid
	case !os.SameFile(entry, opened):
		return errPinnedReplaced
	}
	return nil
}

// pinnedVisibleEntry classifies the directory entry that is visible after the
// open. The opened descriptor says what was opened, not what the name means
// now: os.Root resolves in-root links, so a link swapped in between the look
// and the open still yields a regular descriptor for its target. Only a
// regular entry that is the opened inode is acceptable. A link or a special
// file is fs.ErrInvalid and is never retried; a regular entry of another inode
// is the ordinary withdrawal and republication churn and stays errPinnedReplaced.
func pinnedVisibleEntry(opened, current os.FileInfo) error {
	switch {
	case current.Mode()&fs.ModeSymlink != 0 || !current.Mode().IsRegular():
		return fs.ErrInvalid
	case opened.Mode()&fs.ModeSymlink != 0 || !opened.Mode().IsRegular():
		return fs.ErrInvalid
	case !os.SameFile(opened, current):
		return errPinnedReplaced
	}
	return nil
}

// pinnedOpenFailure classifies a failed open by the directory entry that is
// visible now. A root handle resolves in-root links, so a link to a missing
// target answers fs.ErrNotExist for a name that is still there; reporting that
// answer unchanged would tell the caller the blob is absent and let the upload
// publish over a link. A link or a special file is therefore fs.ErrInvalid and
// is never retried, and a regular entry of another inode is the ordinary
// withdrawal and republication churn and stays errPinnedReplaced. A name that
// is gone is absence, and any other failure — permissions, I/O, an unchanged
// entry — is returned unchanged.
func pinnedOpenFailure(blobs *os.Root, name string, entry os.FileInfo, openErr error) error {
	current, err := blobs.Lstat(name)
	if err != nil {
		return openErr
	}
	switch {
	case current.Mode()&fs.ModeSymlink != 0 || !current.Mode().IsRegular():
		return fs.ErrInvalid
	case os.SameFile(entry, current):
		return openErr
	}
	return errPinnedReplaced
}

// openPinnedRegularWith is the shared body of the platform opens. It takes the
// open step as a value so a fixture can move the name between the first
// directory look and the open; production passes the platform open. The late
// Lstat is what makes the answer about the visible name rather than only about
// the descriptor: a link or a special file there is refused now, while a name
// that disappeared after the open is reported as absence, exactly like a name
// that vanishes between the look and the open. A failed open is classified the
// same way, because the open of a dangling in-root link also answers
// fs.ErrNotExist for a name that is still there.
func openPinnedRegularWith(blobs *os.Root, name string, open func(string) (*os.File, error)) (*os.File, error) {
	entry, err := blobs.Lstat(name)
	if err != nil {
		return nil, err
	}
	if entry.Mode()&fs.ModeSymlink != 0 || !entry.Mode().IsRegular() {
		return nil, fs.ErrInvalid
	}
	file, err := open(name)
	if err != nil {
		return nil, pinnedOpenFailure(blobs, name, entry, err)
	}
	opened, err := file.Stat()
	if err != nil {
		_ = file.Close()
		return nil, err
	}
	current, err := blobs.Lstat(name)
	if err != nil {
		_ = file.Close()
		return nil, err
	}
	if err := pinnedVisibleEntry(opened, current); err != nil {
		_ = file.Close()
		return nil, err
	}
	if err := pinnedEntryConflict(entry, opened); err != nil {
		_ = file.Close()
		return nil, err
	}
	return file, nil
}
