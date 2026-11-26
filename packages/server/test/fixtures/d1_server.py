"""CPU-only HTTP fixture over a locally cached LiquidAI d1 model's native SystemOne API."""
import argparse
import json
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import torch
from transformers import AutoModel


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--model-dir", required=True)
    parser.add_argument("--port", type=int, default=0)
    parser.add_argument("--threads", type=int, default=4)
    parser.add_argument("--requests-log")
    args = parser.parse_args()
    torch.set_num_threads(args.threads)
    torch.set_num_interop_threads(1)
    model_dir = Path(args.model_dir).resolve(strict=True)
    model = AutoModel.from_pretrained(
        str(model_dir), trust_remote_code=True, local_files_only=True,
        dtype=torch.bfloat16,
    ).to("cpu").eval()
    devices = sorted({str(p.device) for p in model.parameters()})
    if devices != ["cpu"]:
        raise RuntimeError(f"CPU fixture loaded parameters on {devices}")
    metadata = {
        "model": "LiquidAI/d1-2B", "revision": model_dir.name,
        "devices": devices, "torch": torch.__version__, "threads": args.threads,
    }
    lock = threading.Lock()

    class Handler(BaseHTTPRequestHandler):
        def reply(self, status, body):
            raw = json.dumps(body, allow_nan=False).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def do_GET(self):
            if self.path == "/health":
                self.reply(200, metadata)
            elif self.path == "/v1/models":
                self.reply(200, {"data": [{"id": metadata["model"]}]})
            else:
                self.reply(404, {"error": "Not found"})

        def do_POST(self):
            if self.path != "/v1/systemone":
                self.reply(404, {"error": "Not found"})
                return
            try:
                size = int(self.headers.get("Content-Length", "0"))
                if not 0 < size <= 65536:
                    self.reply(400, {"error": "Request must contain 1 to 65536 bytes"})
                    return
                body = json.loads(self.rfile.read(size))
                if body.get("model") != metadata["model"]:
                    self.reply(400, {"error": "Unknown model"})
                    return
                with lock, torch.inference_mode():
                    started = time.perf_counter()
                    result = model.system_one(body.get("state"), body["questions"], score_readout="mean")
                    elapsed = time.perf_counter() - started
                    result["model"] = metadata["model"]
                    if args.requests_log:
                        with open(args.requests_log, "a") as log:
                            log.write(json.dumps({"request": body, "response": result, "elapsed_s": elapsed}) + "\n")
                self.reply(200, result)
            except (BrokenPipeError, ConnectionResetError):
                pass
            except Exception as error:
                self.reply(500, {"error": str(error)})

    server = ThreadingHTTPServer(("127.0.0.1", args.port), Handler)
    server.daemon_threads = True
    print(json.dumps({"ready": True, "baseUrl": f"http://127.0.0.1:{server.server_port}/v1", **metadata}), flush=True)
    server.serve_forever()


if __name__ == "__main__":
    main()
