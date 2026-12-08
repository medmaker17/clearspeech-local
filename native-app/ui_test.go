package main

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func newTestServer(t *testing.T) (http.Handler, *AppState, string, string) {
	t.Helper()
	token, err := GenerateSessionToken()
	if err != nil {
		t.Fatalf("GenerateSessionToken failed: %v", err)
	}
	if len(token) != 64 {
		t.Fatalf("expected 64-char hex token, got %d", len(token))
	}
	state := NewAppState()
	runner := NewAudioRunner()
	host := "127.0.0.1:41234"
	handler := StartControlServer(nil, runner, state, host, token)
	return handler, state, host, token
}

func TestControlServerRejectsGETOnMutations(t *testing.T) {
	handler, state, host, token := newTestServer(t)

	for _, ep := range []string{"/api/start", "/api/stop", "/api/control"} {
		req := httptest.NewRequest(http.MethodGet, "http://"+host+ep, nil)
		req.Host = host
		req.Header.Set("Origin", "http://"+host)
		req.Header.Set("X-ClearSpeech-Token", token)
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)
		if rec.Code != http.StatusMethodNotAllowed {
			t.Fatalf("GET %s expected 405 Method Not Allowed, got %d", ep, rec.Code)
		}
		if allow := rec.Header().Get("Allow"); allow != http.MethodPost {
			t.Fatalf("GET %s expected Allow: POST, got %q", ep, allow)
		}
	}

	if state.GetBypass() {
		t.Fatal("state should not be modified by rejected GET requests")
	}
}

func TestControlServerRejectsUnauthorizedAndSpoofedRequests(t *testing.T) {
	handler, state, host, token := newTestServer(t)

	// 1. GET / without token or wrong token -> 401
	for _, target := range []string{"/", "/?token=wrong"} {
		req := httptest.NewRequest(http.MethodGet, "http://"+host+target, nil)
		req.Host = host
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)
		if rec.Code != http.StatusUnauthorized {
			t.Fatalf("GET %s expected 401, got %d", target, rec.Code)
		}
	}

	// 2. API endpoints without X-ClearSpeech-Token or with bad token -> 401
	for _, ep := range []struct {
		method string
		path   string
	}{
		{http.MethodGet, "/api/state"},
		{http.MethodGet, "/api/devices"},
		{http.MethodGet, "/api/licenses"},
		{http.MethodPost, "/api/control"},
		{http.MethodPost, "/api/start"},
		{http.MethodPost, "/api/stop"},
	} {
		for _, tok := range []string{"", "deadbeef"} {
			req := httptest.NewRequest(ep.method, "http://"+host+ep.path, bytes.NewBufferString(`{"bypass":true}`))
			req.Host = host
			req.Header.Set("Origin", "http://"+host)
			if tok != "" {
				req.Header.Set("X-ClearSpeech-Token", tok)
			}
			rec := httptest.NewRecorder()
			handler.ServeHTTP(rec, req)
			if rec.Code != http.StatusUnauthorized {
				t.Fatalf("%s %s (tok=%q) expected 401, got %d", ep.method, ep.path, tok, rec.Code)
			}
		}
	}

	// 3. Spoofed Host header -> 403 even with valid token & Origin
	for _, ep := range []struct {
		method string
		path   string
	}{
		{http.MethodGet, "/?token=" + token},
		{http.MethodGet, "/api/state"},
		{http.MethodPost, "/api/control"},
	} {
		req := httptest.NewRequest(ep.method, "http://"+host+ep.path, bytes.NewBufferString(`{"bypass":true}`))
		req.Host = "evil.example:41234"
		req.Header.Set("Origin", "http://"+host)
		req.Header.Set("X-ClearSpeech-Token", token)
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)
		if rec.Code != http.StatusForbidden {
			t.Fatalf("spoofed Host on %s %s expected 403, got %d", ep.method, ep.path, rec.Code)
		}
	}

	// 4. Missing or cross-origin Origin on POST mutations -> 403 even with valid Host & token
	for _, ep := range []string{"/api/start", "/api/stop", "/api/control"} {
		for _, origin := range []string{"", "https://evil.example", "http://127.0.0.1:9999"} {
			req := httptest.NewRequest(http.MethodPost, "http://"+host+ep, bytes.NewBufferString(`{"bypass":true}`))
			req.Host = host
			req.Header.Set("X-ClearSpeech-Token", token)
			if origin != "" {
				req.Header.Set("Origin", origin)
			}
			rec := httptest.NewRecorder()
			handler.ServeHTTP(rec, req)
			if rec.Code != http.StatusForbidden {
				t.Fatalf("POST %s (Origin=%q) expected 403, got %d", ep, origin, rec.Code)
			}
		}
	}

	if state.GetBypass() {
		t.Fatal("state must remain untouched after unauthorized requests")
	}
}

func TestControlServerAllowsValidAuthenticatedRequests(t *testing.T) {
	handler, state, host, token := newTestServer(t)

	// 1. Valid GET /?token=...
	reqHome := httptest.NewRequest(http.MethodGet, "http://"+host+"/?token="+token, nil)
	reqHome.Host = host
	recHome := httptest.NewRecorder()
	handler.ServeHTTP(recHome, reqHome)
	if recHome.Code != http.StatusOK || !strings.Contains(recHome.Body.String(), token) {
		t.Fatalf("GET / expected 200 with session token injected, got %d", recHome.Code)
	}

	// 2. Valid POST /api/control
	reqCtrl := httptest.NewRequest(http.MethodPost, "http://"+host+"/api/control", bytes.NewBufferString(`{"bypass":true,"wetMix":0.5,"model":"gtcrn"}`))
	reqCtrl.Host = host
	reqCtrl.Header.Set("Origin", "http://"+host)
	reqCtrl.Header.Set("X-ClearSpeech-Token", token)
	recCtrl := httptest.NewRecorder()
	handler.ServeHTTP(recCtrl, reqCtrl)
	if recCtrl.Code != http.StatusOK {
		t.Fatalf("POST /api/control expected 200, got %d: %s", recCtrl.Code, recCtrl.Body.String())
	}

	// 3. Valid GET /api/state reflects update
	reqState := httptest.NewRequest(http.MethodGet, "http://"+host+"/api/state", nil)
	reqState.Host = host
	reqState.Header.Set("X-ClearSpeech-Token", token)
	recState := httptest.NewRecorder()
	handler.ServeHTTP(recState, reqState)
	if recState.Code != http.StatusOK {
		t.Fatalf("GET /api/state expected 200, got %d", recState.Code)
	}
	var got AppState
	if err := json.Unmarshal(recState.Body.Bytes(), &got); err != nil {
		t.Fatalf("invalid JSON from /api/state: %v", err)
	}
	if !got.Bypass || got.WetMix != 0.5 || got.Model != ModelGTCRN || state.GetModel() != ModelGTCRN {
		t.Fatalf("unexpected state after valid control POST: %+v", got)
	}

	// 4. Valid POST /api/stop
	reqStop := httptest.NewRequest(http.MethodPost, "http://"+host+"/api/stop", nil)
	reqStop.Host = host
	reqStop.Header.Set("Origin", "http://"+host)
	reqStop.Header.Set("X-ClearSpeech-Token", token)
	recStop := httptest.NewRecorder()
	handler.ServeHTTP(recStop, reqStop)
	if recStop.Code != http.StatusOK {
		t.Fatalf("POST /api/stop expected 200, got %d", recStop.Code)
	}
}
