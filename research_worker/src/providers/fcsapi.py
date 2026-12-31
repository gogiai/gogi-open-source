import os
import queue
import threading
from src.database import db
from dotenv import load_dotenv
from fcs_client_lib import FCSClient

load_dotenv()

# Standard Python queue to bridge FastAPI -> FCS thread
fcs_subscription_queue = queue.Queue()

def run_fcs_stream():
    api_key = os.getenv("FCS_API_KEY", "").strip()
    if not api_key:
        print("[FCS API] Error: FCS_API_KEY not found in .env")
        return

    client = FCSClient(api_key)
    # client.show_logs = True # Uncomment for verbose logs

    @client.on_connected
    def on_connected():
        print("[FCS API] Connected and Authenticated.")

    @client.on_message
    def on_message(data):
        if data.get('type') == 'price':
            raw_sym = data.get('symbol', '')
            clean_sym = raw_sym.split(":")[-1] # FX:EURUSD -> EURUSD
            price = data.get('prices', {}).get('c')
            if price is not None:
                db.update_price(clean_sym, float(price))

    @client.on_error
    def on_error(*args, **kwargs):
        # FIX: Accept any number of arguments
        print(f"[FCS API] Error: {args} {kwargs}")

    @client.on_close
    def on_close(*args, **kwargs):
        # FIX: Accept any number of arguments
        print(f"[FCS API] Connection closed. Details: {args} {kwargs}")

    # 1. Start the connection
    client.connect()
    client.run_forever(blocking=False)
    print("[FCS API] Background thread started.")

    # 2. Dedicated thread to pull from the queue and subscribe
    def subscription_worker():
        while True:
            try:
                sym = fcs_subscription_queue.get(timeout=1.0)
                f_sym = sym if ":" in sym else f"FX:{sym}"
                client.join(f_sym, "1")
                print(f"[FCS API] Subscribed to {f_sym}")
            except queue.Empty:
                continue
            except Exception as e:
                print(f"[FCS API] Subscription error: {e}")

    threading.Thread(target=subscription_worker, daemon=True).start()