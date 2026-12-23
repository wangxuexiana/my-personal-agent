"""本地 BGE-M3 向量服务。模型只加载一次，不保存请求文本。"""
import json
import os
import sys
import threading
from contextlib import closing
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

from llama_cpp import Llama


def model_path():
    if os.getenv("BGE_M3_PATH"):
        return Path(os.environ["BGE_M3_PATH"])
    # 直接复用本机 Ollama 格式的 GGUF 权重，无需启动 Ollama。
    root = Path(os.getenv("OLLAMA_MODELS", r"D:\models"))
    manifest = root / "manifests/registry.ollama.ai/library/bge-m3/latest"
    layers = json.loads(manifest.read_text(encoding="utf-8"))["layers"]
    digest = next(layer["digest"] for layer in layers if layer["mediaType"].endswith(".model"))
    return root / "blobs" / digest.replace(":", "-")


class Handler(BaseHTTPRequestHandler):
    def do_POST(self):
        if self.path != "/embed" or self.headers.get_content_type() != "application/json":
            return self.send_error(400)
        try:
            size = int(self.headers.get("Content-Length", 0))
            if not 0 < size <= 1_000_000:
                return self.send_error(413)
            texts = json.loads(self.rfile.read(size))["texts"]
            if not isinstance(texts, list) or not 1 <= len(texts) <= 16:
                return self.send_error(400)
            if not all(isinstance(t, str) and t.strip() for t in texts):
                return self.send_error(400)
        except (ValueError, KeyError, TypeError):
            return self.send_error(400)

        # 当前版本的 BERT 后端逐条编码，多条请求共用一个模型。
        vectors = [model.embed(text, normalize=True) for text in texts]
        body = json.dumps(vectors, allow_nan=False).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):
        pass


if __name__ == "__main__":
    path = model_path().resolve()
    stat = path.stat()
    version = f"bge-m3:cls:v1:{path.name}:{stat.st_size}:{stat.st_mtime_ns}"
    with closing(Llama(model_path=str(path), embedding=True, n_ctx=1024, n_batch=1024,
                       n_ubatch=1024, n_threads=4, n_threads_batch=4, verbose=False)) as model:
        if model.n_embd() != 1024:
            raise ValueError("Expected BGE-M3 with 1024 dimensions")
        with HTTPServer(("127.0.0.1", 0), Handler) as server:
            print(json.dumps({"port": server.server_port, "version": version}), flush=True)
            if "--managed" in sys.argv:
                # Node 退出时管道关闭，随之释放模型和端口。
                def watch_parent():
                    sys.stdin.buffer.read()
                    server.shutdown()

                threading.Thread(target=watch_parent, daemon=True).start()
            server.serve_forever(poll_interval=0.1)
