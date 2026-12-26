# Diagnose sustained event-loop delay

Use a standalone Node server on Unix. Function hosts and test imports do not install the signal handler. Choose a single replica. Set `PROFILE_DIR` to an existing writable directory dedicated to that replica if the default `/tmp` is unsuitable.

1. Identify the Node PID for `dist/server.js` with `ps -eo pid,args`. Avoid signaling the container init process. In Kubernetes use `kubectl exec "$pod" -- ps -eo pid,args`.
2. During the slowdown, run `kill -USR2 "$pid"` locally or `kubectl exec "$pod" -- kill -USR2 "$pid"`. Sampling adds overhead. Each capture lasts about ten seconds and ignores overlapping requests. A blocked event loop can delay signal handling.
3. Look for **CPU profile saved** and the file path in server logs. On failure check directory permissions and available space. The three latest matching lab profiles remain in the directory.
4. For a pod, set `file` to the logged path and run `kubectl cp "$pod:$file" ./incident.cpuprofile`. Treat profiles as private because they include code paths and function names.
5. Load the file in Chrome DevTools Performance. Inspect the bottom-up view by self time. Compare the hottest functions with an idle sample. The profile covers the server thread only.
