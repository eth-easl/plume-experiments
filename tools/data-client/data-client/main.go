package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"github.com/sirupsen/logrus"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"path"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"system-runner/util"
	"time"
)

var (
	configPath  = flag.String("config", "config_default.json", "Path to the configuration file")
	storagePath = flag.String("storagePath", "storage", "Path where the data is stored")
)

type clientConfig struct {
	Host        string `json:"host"`
	Port        string `json:"port"`
	Verbosity   string `json:"verbosity"`
	TracePath   string `json:"tracePath"`
	MetricsPath string `json:"metricsPath"`
}

func getLocalIP() string {
	cmd := exec.Command("bash", "-c", "/usr/bin/netstat -ie | grep -B1 '10.0.1' | sed -n 2p | tr -s ' ' | cut -d ' ' -f 3")
	stdout, err := cmd.Output()

	if err != nil {
		logrus.Fatal(err)
	}

	ip := string(stdout)
	ip = ip[0 : len(ip)-1]

	return ip
}

func loadConfig(path *string) *clientConfig {
	jsonFile, err := os.ReadFile(*path)
	if err != nil {
		logrus.Fatalf("Failed to read client config file: %v", err)
	}

	var config clientConfig
	err = json.Unmarshal(jsonFile, &config)
	if err != nil {
		logrus.Fatalf("Failed to unmarshal client config file: %v", err)
	}

	// resolve dynamic host
	if config.Host == "dynamic" {
		config.Host = getLocalIP()
	}

	return &config
}

type tracer struct {
	outFile   *os.File
	startTime time.Time
}

func newTracer(outPath string) *tracer {
	t := &tracer{}

	var err error
	directory := filepath.Dir(outPath)
	if _, err = os.Stat(directory); os.IsNotExist(err) {
		if err = os.Mkdir(directory, 0777); err != nil {
			logrus.Fatalf("Got error writing traces: %v", err)
		}
	}
	_ = os.Remove(outPath)
	t.outFile, err = os.Create(outPath)
	if err != nil {
		logrus.Fatalf("Got error writing traces: %v", err)
	}

	_, err = t.outFile.WriteString("method,resource,start_offset_ms,duration_ms\n")
	if err != nil {
		logrus.Fatalf("Got error writing traces: %v", err)
	}

	t.startTime = time.Now()
	return t
}

func (t *tracer) add(method string, res string, tsStart time.Time, tsEnd time.Time) {
	_, err := t.outFile.WriteString(fmt.Sprintf("%s,%s,%d,%d\n", method, res, tsStart.Sub(t.startTime).Microseconds(), tsEnd.Sub(tsStart).Microseconds()))
	if err != nil {
		logrus.Fatalf("Got error writing traces: %v", err)
	}
}

func (t *tracer) Close() {
	if t.outFile != nil {
		err := t.outFile.Close()
		if err != nil {
			logrus.Errorf("Failed to close the trace file!")
		}
	}
}

type fileMetrics struct {
	getRequests  int64
	headRequests int64
	bytesSent    int64
}

type metrics struct {
	mu    sync.Mutex
	files map[string]*fileMetrics
}

func newMetrics() *metrics {
	return &metrics{files: make(map[string]*fileMetrics)}
}

func (m *metrics) entry(res string) *fileMetrics {
	fm, ok := m.files[res]
	if !ok {
		fm = &fileMetrics{}
		m.files[res] = fm
	}
	return fm
}

func (m *metrics) addGet(res string, bytes int64) {
	if m == nil {
		return
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	fm := m.entry(res)
	fm.getRequests++
	fm.bytesSent += bytes
}

func (m *metrics) addHead(res string) {
	if m == nil {
		return
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	m.entry(res).headRequests++
}

func (m *metrics) writeCSV(w io.Writer) error {
	m.mu.Lock()
	defer m.mu.Unlock()

	resources := make([]string, 0, len(m.files))
	for res := range m.files {
		resources = append(resources, res)
	}
	sort.Strings(resources)

	if _, err := io.WriteString(w, "resource,get_requests,head_requests,bytes_sent\n"); err != nil {
		return err
	}
	for _, res := range resources {
		fm := m.files[res]
		if _, err := fmt.Fprintf(w, "%s,%d,%d,%d\n", res, fm.getRequests, fm.headRequests, fm.bytesSent); err != nil {
			return err
		}
	}
	return nil
}

func (m *metrics) writeFile(outPath string) error {
	if err := os.MkdirAll(filepath.Dir(outPath), 0777); err != nil {
		return err
	}
	f, err := os.Create(outPath)
	if err != nil {
		return err
	}
	if err = m.writeCSV(f); err != nil {
		f.Close()
		return err
	}
	return f.Close()
}

func storeData(filePath string, data []byte) error {
	osPath := path.Join(*storagePath, filePath)
	err := os.MkdirAll(path.Dir(osPath), os.ModePerm)
	if err != nil {
		logrus.Errorf("Failed to create directories for path '%s': %v", osPath, err)
	}

	fileInfo, err := os.Stat(osPath)
	if err != nil {
		if !os.IsNotExist(err) {
			logrus.Errorf("StoreData failed: %v", err)
			return err
		}
	} else {
		if fileInfo.IsDir() {
			logrus.Errorf("StoreData failed - target path is a directory")
			return fmt.Errorf("target path is a directory")
		} else {
			logrus.Warnf("Overwriting existing file '%s'", filePath)
		}
	}

	err = os.WriteFile(osPath, data, os.ModePerm)
	if err != nil {
		logrus.Errorf("Failed to write data to '%s': %v", osPath, err)
		return err
	}

	logrus.Debugf("Wrote data to '%s' (size=%d)", osPath, len(data))
	return nil
}

func fetchData(filePath string, rng *httpRange) ([]byte, error) {
	osPath := path.Join(*storagePath, filePath)

	if rng == nil {
		data, err := os.ReadFile(osPath)
		if err != nil {
			logrus.Errorf("Failed to read data from '%s': %v", osPath, err)
			return nil, err
		}

		logrus.Debugf("Fetched data from '%s' (size=%d)", osPath, len(data))
		return data, nil
	}

	f, err := os.Open(osPath)
	if err != nil {
		return nil, err
	}
	defer f.Close()

	if _, err = f.Seek(rng.start, io.SeekStart); err != nil {
		return nil, err
	}

	buffer := make([]byte, rng.length)
	n, err := io.ReadFull(f, buffer)
	if err != nil && err != io.EOF && err != io.ErrUnexpectedEOF {
		return nil, err
	}

	logrus.Debugf("Fetched data from '%s' (offset=%d size=%d)", osPath, rng.start, n)
	return buffer[:n], nil
}

type httpRange struct {
	start  int64
	length int64
}

func parseRange(header string, total int64) (*httpRange, error) {
	const prefix = "bytes="
	if !strings.HasPrefix(header, prefix) {
		return nil, nil
	}

	spec := strings.TrimSpace(strings.TrimPrefix(header, prefix))
	if spec == "" || strings.Contains(spec, ",") {
		return nil, nil
	}

	dash := strings.IndexByte(spec, '-')
	if dash < 0 {
		return nil, nil
	}
	startStr := strings.TrimSpace(spec[:dash])
	endStr := strings.TrimSpace(spec[dash+1:])

	// Suffix range: "bytes=-N" -> the last N bytes of the file.
	if startStr == "" {
		n, err := strconv.ParseInt(endStr, 10, 64)
		if err != nil || n < 0 {
			return nil, nil
		}
		if n == 0 || total == 0 {
			return nil, errors.New("requested range not satisfiable")
		}
		if n >= total {
			return &httpRange{start: 0, length: total}, nil
		}
		return &httpRange{start: total - n, length: n}, nil
	}

	start, err := strconv.ParseInt(startStr, 10, 64)
	if err != nil || start < 0 {
		return nil, nil
	}
	if start >= total {
		return nil, errors.New("requested range not satisfiable")
	}

	end := total - 1
	if endStr != "" {
		end, err = strconv.ParseInt(endStr, 10, 64)
		if err != nil || end < start {
			return nil, nil
		}
		if end >= total {
			end = total - 1
		}
	}
	return &httpRange{start: start, length: end - start + 1}, nil
}

func getRequestHandler(t *tracer, m *metrics) func(http.ResponseWriter, *http.Request) {
	return func(w http.ResponseWriter, r *http.Request) {
		logrus.Tracef("Handling request from %s for %s (%s) (%v)", r.RemoteAddr, r.URL, r.Method, r.Header)
		timeStart := time.Now()
		switch r.Method {
		case "HEAD":
			filePath := strings.TrimPrefix(r.URL.Path, "/")
			osPath := path.Join(*storagePath, filePath)
			fileInfo, err := os.Stat(osPath)
			if err != nil {
				w.WriteHeader(http.StatusNotFound)
				return
			}
			if fileInfo.IsDir() {
				w.WriteHeader(http.StatusForbidden)
				return
			}
			w.Header().Set("Accept-Ranges", "bytes")
			w.Header().Set("Content-Length", fmt.Sprintf("%d", fileInfo.Size()))
			w.WriteHeader(http.StatusOK)
			m.addHead(r.URL.Path)

		case "GET":
			filePath := strings.TrimPrefix(r.URL.Path, "/")
			osPath := path.Join(*storagePath, filePath)
			fileInfo, err := os.Stat(osPath)
			if err != nil {
				if os.IsNotExist(err) {
					http.Error(w, err.Error(), http.StatusNotFound)
				} else {
					logrus.Errorf("GET request for '%s' failed: %v", filePath, err)
					http.Error(w, err.Error(), http.StatusInternalServerError)
				}
				return
			}
			if fileInfo.IsDir() {
				http.Error(w, "target path is a directory", http.StatusForbidden)
				return
			}
			total := fileInfo.Size()

			w.Header().Set("Accept-Ranges", "bytes")

			rng, err := parseRange(r.Header.Get("Range"), total)
			if err != nil {
				w.Header().Set("Content-Range", fmt.Sprintf("bytes */%d", total))
				http.Error(w, err.Error(), http.StatusRequestedRangeNotSatisfiable)
				return
			}

			data, err := fetchData(filePath, rng)
			if err != nil {
				logrus.Errorf("GET request for '%s' failed: %v", filePath, err)
				http.Error(w, err.Error(), http.StatusInternalServerError)
				return
			}

			w.Header().Set("Content-Length", fmt.Sprintf("%d", len(data)))
			if rng != nil {
				w.Header().Set("Content-Range", fmt.Sprintf("bytes %d-%d/%d", rng.start, rng.start+rng.length-1, total))
				w.WriteHeader(http.StatusPartialContent)
			}
			n, err := w.Write(data)
			m.addGet(r.URL.Path, int64(n))
			if err != nil {
				logrus.Errorf("Failed to write data to http response: %v", err)
				return
			}

		case "POST":
			filePath := strings.TrimPrefix(r.URL.Path, "/")
			data, err := io.ReadAll(r.Body)
			if err != nil {
				logrus.Errorf("Failed to read PUT request body for '%s': %v", filePath, err)
				http.Error(w, err.Error(), http.StatusBadRequest)
				return
			}

			err = storeData(filePath, data)
			if err != nil {
				logrus.Errorf("Failed to store data for '%s': %v", filePath, err)
				http.Error(w, err.Error(), http.StatusInternalServerError)
				return
			}

			w.WriteHeader(http.StatusOK)
		}
		timeEnd := time.Now()
		if t != nil {
			t.add(r.Method, r.URL.Path, timeStart, timeEnd)
		}
	}

}

func main() {
	flag.Parse()

	cfg := loadConfig(configPath)
	util.SetupLogger(cfg.Verbosity)
	logrus.Infof("Using storage path '%s'", *storagePath)

	serverAddress := net.JoinHostPort(cfg.Host, cfg.Port)
	logrus.Infof("Creating a server at %s", serverAddress)

	var t *tracer
	if len(cfg.TracePath) > 0 {
		logrus.Infof("Using tracer with output: %s", cfg.TracePath)
		t = newTracer(cfg.TracePath)
	}

	var m *metrics
	if len(cfg.MetricsPath) > 0 {
		logrus.Infof("Using metrics with output (written on shutdown): %s", cfg.MetricsPath)
		m = newMetrics()
	}

	mux := http.NewServeMux()
	mux.HandleFunc("/", getRequestHandler(t, m))

	server := &http.Server{Addr: serverAddress, Handler: mux}

	// On SIGINT/SIGTERM, stop accepting requests, let in-flight ones finish,
	// and then persist the metrics and close the trace file.
	stop := make(chan os.Signal, 1)
	signal.Notify(stop, os.Interrupt, syscall.SIGTERM)
	serverErr := make(chan error, 1)
	go func() { serverErr <- server.ListenAndServe() }()

	select {
	case err := <-serverErr:
		if err != nil && !errors.Is(err, http.ErrServerClosed) {
			logrus.Fatalf("Failed to start server: %s\n", err)
		}
	case sig := <-stop:
		logrus.Infof("Received %v, shutting down", sig)
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		if err := server.Shutdown(ctx); err != nil {
			logrus.Errorf("Server shutdown failed: %v", err)
		}
		cancel()
	}

	if m != nil {
		if err := m.writeFile(cfg.MetricsPath); err != nil {
			logrus.Errorf("Failed to write metrics to '%s': %v", cfg.MetricsPath, err)
		} else {
			logrus.Infof("Wrote metrics to '%s'", cfg.MetricsPath)
		}
	}
	if t != nil {
		t.Close()
	}
	logrus.Infof("Server closed")
}
