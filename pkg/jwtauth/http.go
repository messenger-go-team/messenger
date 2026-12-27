package jwtauth

import (
	"context"
	"net/http"
	"strings"
)

// Middleware authenticates exactly one Authorization: Bearer header. Credentials
// in query parameters and cookies are not accepted by this REST middleware.
// Mount it on protected routes; login, refresh and health routes stay public.
func (v *Verifier) Middleware(next http.Handler) http.Handler {
	return v.middleware(next, "no-store")
}

// PrivateMiddleware applies the private resource cache contract to both
// authorized and unauthorized responses, without changing legacy routes.
func (v *Verifier) PrivateMiddleware(next http.Handler) http.Handler {
	return v.middleware(next, "private, no-store")
}

func (v *Verifier) middleware(next http.Handler, cacheControl string) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if cacheControl == "private, no-store" {
			w.Header().Set("Cache-Control", cacheControl)
		}
		values := r.Header.Values("Authorization")
		if len(values) != 1 {
			unauthorized(w, cacheControl)
			return
		}
		scheme, raw, found := strings.Cut(values[0], " ")
		raw = strings.TrimLeft(raw, " ")
		if !found || !strings.EqualFold(scheme, "Bearer") || raw == "" {
			unauthorized(w, cacheControl)
			return
		}
		identity, err := v.Verify(raw)
		if err != nil {
			unauthorized(w, cacheControl)
			return
		}
		ctx := context.WithValue(r.Context(), identityKey{}, identity)
		next.ServeHTTP(w, r.WithContext(ctx))
	})
}

func unauthorized(w http.ResponseWriter, cacheControl string) {
	w.Header().Set("WWW-Authenticate", "Bearer")
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", cacheControl)
	w.WriteHeader(http.StatusUnauthorized)
	// Client disconnects do not change the authentication result. Do not log credentials.
	_, _ = w.Write([]byte("{\"code\":\"unauthorized\",\"message\":\"Требуется действующий access-токен.\"}\n"))
}
