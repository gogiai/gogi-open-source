import os
import json
import anthropic

# --- PLACEHOLDERS ---
# Put your actual API key here, or leave as None to use the environment variable
CLAUDE_API_KEY = os.getenv("ANTHROPIC_API_KEY", "YOUR_API_KEY_HERE")

# Model name. Change to "claude-3-5-sonnet-20241022" or whatever the exact API string is
MODEL_NAME = "claude-sonnet-5.5" 
# --------------------

# The system prompt teaches the model exactly how to behave and format its output.
SYSTEM_PROMPT = """
You are a financial data routing assistant. 
Your task is to receive a user's prompt and extract all financial symbols mentioned.
You must categorize each symbol into one of these exact market types: "crypto", "forex", "stocks", or "commodities".

You must output ONLY a valid JSON array of objects. 
Do not include any conversational text, greetings, or markdown formatting like ```json.
Just the raw JSON array.

Example format:
[
  {"symbol": "BTC", "market_type": "crypto"},
  {"symbol": "EURUSD", "market_type": "forex"},
  {"symbol": "AAPL", "market_type": "stocks"},
  {"symbol": "GOLD", "market_type": "commodities"}
]
"""

def generate_query_json(user_prompt: str):
    """
    Sends the user prompt to the LLM and returns the parsed JSON array.
    """
    # Initialize the Claude client
    client = anthropic.Anthropic(api_key=CLAUDE_API_KEY)

    try:
        # Call the LLM
        response = client.messages.create(
            model=MODEL_NAME,
            max_tokens=1024,
            system=SYSTEM_PROMPT,
            messages=[
                {"role": "user", "content": user_prompt}
            ]
        )

        # Extract the text response
        raw_text = response.content[0].text.strip()

        # Clean up potential markdown formatting just in case the model ignores instructions
        if raw_text.startswith("```json"):
            raw_text = raw_text.replace("```json", "").replace("```", "").strip()
        elif raw_text.startswith("```"):
            raw_text = raw_text.replace("```", "").strip()

        # Parse the JSON into a Python list of dictionaries
        parsed_json = json.loads(raw_text)
        
        return parsed_json

    except json.JSONDecodeError as e:
        print(f"LLM did not return valid JSON: {e}")
        print(f"Raw output was: {raw_text}")
        return []
    except Exception as e:
        print(f"LLM API Error: {e}")
        return []