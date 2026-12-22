// Moteur du mode vision : chaque compte choisit le sien et saisit son jeton.
import { actionButton, api, field, h, toast } from "./ui.js";
import { guarded } from "./account.js";

export function enginePanel() {
  const box = h("div");
  const draw = async () => {
    const { presets, engine } = await api("GET", "ai");
    const provider = h("select", {}, h("option", { value: "" }, "Choisir…"),
      presets.map((p) => h("option", { value: p.id }, p.name)), h("option", { value: "custom" }, "Personnalisé…"));
    provider.value = engine?.provider || "";
    const isCustom = engine?.provider === "custom";
    const url = h("input", { type: "url", value: isCustom ? engine.url : "", placeholder: "https://ia.example.org/v1", spellcheck: false });
    const format = h("select", {}, h("option", { value: "openai" }, "OpenAI (Ollama, vLLM, LM Studio…)"), h("option", { value: "anthropic" }, "Anthropic"));
    if (isCustom) format.value = engine.format;
    const names = h("datalist", { id: "ai-models" });
    const model = h("input", { value: engine?.model || "", autocomplete: "off", spellcheck: false, placeholder: "Modèle sachant lire les images" });
    model.setAttribute("list", "ai-models");
    const token = h("input", { type: "password", autocomplete: "new-password" });
    const custom = h("div.columns", field("Adresse de l'API", url), field("Format de l'API", format));
    const values = () => ({
      provider: provider.value, format: format.value, url: url.value.trim(), model: model.value.trim(), token: token.value.trim(),
    });
    const details = h("div", custom, h("div.columns", field("Jeton (token)", token), field("Modèle", model)), names,
      h("div.actions",
        actionButton("Enregistrer", async () => {
          await api("PUT", "ai", values());
          toast("Moteur IA enregistré");
          await draw();
        }),
        actionButton("Lister les modèles", async () => {
          const { models } = await api("POST", "ai/models", values());
          names.replaceChildren(...models.map((name) => h("option", { value: name })));
          toast(models.length ? `Connexion réussie, ${models.length} modèles proposés` : "Connexion réussie, aucun modèle annoncé");
          model.focus();
        }, "secondary"),
        engine && h("button.danger", {
          onclick: guarded(async () => {
            if (!confirm("Retirer le moteur IA et son jeton ?")) return;
            await api("DELETE", "ai");
            await draw();
          }),
        }, "Retirer")));
    const sync = () => {
      details.hidden = !provider.value;
      custom.hidden = provider.value !== "custom";
      token.placeholder = engine?.has_token && provider.value === engine.provider ? "Enregistré ; laisser vide pour le garder" : "";
    };
    provider.onchange = () => {
      model.value = provider.value === engine?.provider ? engine.model : "";
      token.value = ""; // un jeton saisi pour un moteur ne part pas vers un autre
      names.replaceChildren();
      sync();
    };
    sync();
    box.replaceChildren(field("Moteur", provider), details);
  };
  guarded(draw)();
  return h("section", h("h2", "Mode vision (IA)"),
    h("p.muted", "Dans « Modifier », repère les zones à remplir et y place l'identité choisie. L'image et le texte des pages analysées ",
      "sont envoyés au moteur, avec les libellés de l'identité mais jamais leurs valeurs. Le jeton est chiffré sur le serveur."), box);
}
