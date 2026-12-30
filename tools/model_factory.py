"""Provider-neutral CVDP evaluator factory.

CVDP's built-in model whitelist is left unchanged. For arbitrary models, use
an OpenAI-compatible provider explicitly: OPENAI_BASE_URL plus OPENAI_USER_KEY
(or the provider's supported credentials/arguments). Model name is taken
verbatim; Claude/OpenAI/Cipher selection is never implicit.
"""
from typing import Optional, Any
from src.llm_lib.model_factory import ModelFactory
from src.llm_lib.openai_llm import OpenAI_Instance


class CustomModelFactory(ModelFactory):
    def create_model(self, model_name: str, context: Any = None,
                     key: Optional[str] = None, **kwargs):
        if not model_name or not model_name.strip():
            raise ValueError('Explicit model name required for target-modem RTL generation')
        return OpenAI_Instance(context=context, key=key, model=model_name)
