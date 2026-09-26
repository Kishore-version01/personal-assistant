import asyncio
import sys
import logging
from agent.runtime.agent import AgentRuntime
from agent.config.settings import agent_settings

logging.basicConfig(level=agent_settings.LOG_LEVEL)


async def main():
    agent = AgentRuntime()
    if len(sys.argv) > 1:
        # One-shot command line invocation (e.g. `python -m agent.main "Remind me to..."`)
        query = " ".join(sys.argv[1:])
        print(f"\nUser: {query}")
        response = await agent.process_user_input(query)
        print(f"Assistant: {response}\n")
    else:
        # Interactive CLI mode
        print("\nPersonal AI Assistant (Local Agent)")
        print("Type 'exit' or 'quit' to stop.\n")
        while True:
            try:
                user_input = input("You > ").strip()
                if not user_input:
                    continue
                if user_input.lower() in ("exit", "quit"):
                    print("Goodbye!")
                    break
                response = await agent.process_user_input(user_input)
                print(f"Assistant > {response}\n")
            except (KeyboardInterrupt, EOFError):
                print("\nExiting.")
                break


if __name__ == "__main__":
    asyncio.run(main())
