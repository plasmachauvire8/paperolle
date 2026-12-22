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
    const price = (value) => h("input", { type: "number", min: 0, step: "any", value: value ?? "", placeholder: "automatique si connu" });
    const priceIn = price(engine?.price_in);
    const priceOut = price(engine?.price_out);
    const amount = (input) => (input.value === "" ? null : Number(input.value));
    model.onchange = () => { priceIn.value = priceOut.value = ""; }; // le tarif dépend du modèle
    const custom = h("div.columns", field("Adresse de l'API", url), field("Format de l'API", format));
    const values = () => ({
      provider: provider.value, format: format.value, url: url.value.trim(), model: model.value.trim(), token: token.value.trim(),
      price_in: amount(priceIn), price_out: amount(priceOut),
    });
    const details = h("div", custom, h("div.columns", field("Jeton (token)", token), field("Modèle", model)), names,
      h("div.columns", field("Tarif des tokens envoyés ($ par million)", priceIn), field("Tarif des tokens reçus ($ par million)", priceOut)),
      h("p.muted.small", "Vide : tarif cherché dans la liste publique d'OpenRouter. Corrigez-le s'il diffère de votre contrat ; 0 pour un moteur local."),
      h("div.actions",
        actionButton("Enregistrer", async () => {
          await api("PUT", "ai", values());
          const found = await api("POST", "ai/price").catch(() => ({}));
          toast(found.price_in == null || found.price_out == null ? "Moteur IA enregistré ; tarif inconnu, à saisir pour voir le coût" : "Moteur IA enregistré");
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
      const same = provider.value === engine?.provider;
      model.value = same ? engine.model : "";
      priceIn.value = (same ? engine.price_in : null) ?? "";
      priceOut.value = (same ? engine.price_out : null) ?? "";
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
