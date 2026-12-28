package server

import "testing"

// TestMewPocketAlbumKeysSeparateKinds pins the 3 independent app_settings
// pointers: thumbnails and sprites must not share the legacy image key (that
// collision routed every sprite into the thumbnail album and kept resurrecting
// a stale/foreign album id).
func TestMewPocketAlbumKeysSeparateKinds(t *testing.T) {
	video := mewPocketAlbumKey("video")
	clips := mewPocketAlbumKey("clips")
	thumb := mewPocketAlbumKey("thumbnail")
	sprite := mewPocketAlbumKey("sprite")
	if clips == "" || clips == video || clips == thumb || clips == sprite || clips == mewPocketAlbumKey("image") {
		t.Fatalf("clips album key must be distinct, got %q", clips)
	}
	if video != "archive:mewpocket_album_video" {
		t.Errorf("video key = %q", video)
	}
	if thumb != "archive:mewpocket_album_thumbnail" {
		t.Errorf("thumbnail key = %q", thumb)
	}
	if sprite != "archive:mewpocket_album_sprite" {
		t.Errorf("sprite key = %q", sprite)
	}
	if video == thumb || video == sprite || thumb == sprite {
		t.Fatalf("album keys collide: video=%q thumbnail=%q sprite=%q", video, thumb, sprite)
	}
	if legacy := mewPocketAlbumKey("image"); legacy != "archive:mewpocket_album_image" {
		t.Errorf("legacy image key = %q", legacy)
	}
}
