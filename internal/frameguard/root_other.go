//go:build !linux

package frameguard

type Root struct{}
type Owner struct{ Device, Inode int64 }

func Open(string, string) (*Root, error)                           { return nil, ErrUnsupported }
func (*Root) Close() error                                         { return nil }
func (*Root) Check() error                                         { return ErrUnsupported }
func (*Root) Identity() Identity                                   { return Identity{} }
func (*Root) Create(string) (*Owner, error)                        { return nil, ErrUnsupported }
func (*Root) Probe(string, Identity, int64, int64) (*Owner, error) { return nil, ErrUnsupported }
func (*Owner) Close() error                                        { return nil }

func (*Owner) Preserve()                  {}
func (*Owner) DiscardUnregistered() error { return ErrUnsupported }
