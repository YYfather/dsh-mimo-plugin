window.__ModuleLoader__.load({
	id: "@maimu/dsh-mimo-plugin",
	factory: (require) => {
		var module = { exports: {} };
		var exports = module.exports;

		const React = require("react");

		// Config routes are same-origin (host profile plugin registers them):
		// GET /mimo-config/status → public view (key masked)
		// POST /mimo-config/save   → merge + persist, returns public view
		function statusUrl() { return "/mimo-config/status"; }
		function saveUrl() { return "/mimo-config/save"; }

		function StatusLine(props) {
			var cfg = props.cfg;
			var text = cfg && cfg.configured ? "已配置密钥 " + (cfg.keyMasked || "") : "未配置 API Key";
			var color = cfg && cfg.configured ? "#3fb56b" : "#e0a23c";
			return React.createElement("div", { style: { fontSize: 12, padding: "6px 8px", borderRadius: 6, background: "rgba(128,128,128,0.08)", margin: "6px 0" } },
				React.createElement("span", { style: { color: color, fontWeight: 600 } }, text),
				cfg && cfg.credentialRef ? React.createElement("div", { style: { fontSize: 11, opacity: 0.6, marginTop: 2 } }, "DSH 凭据引用：" + cfg.credentialRef) : null,
				cfg && cfg.apiKeyFromEnv ? React.createElement("div", { style: { fontSize: 11, opacity: 0.6, marginTop: 2 } }, "（密钥来自环境变量 XIAOMI_API_KEY）") : null,
				cfg && cfg.configPath ? React.createElement("div", { style: { fontSize: 11, opacity: 0.6, marginTop: 2, wordBreak: "break-all" } }, "配置文件: " + cfg.configPath) : null
			);
		}

		function Field(props) {
			return React.createElement("div", { style: { margin: "10px 0" } },
				React.createElement("label", { style: { display: "block", fontSize: 12, opacity: 0.8, marginBottom: 4 } }, props.label),
				React.createElement("input", {
					value: props.value,
					type: props.type || "text",
					placeholder: props.placeholder || "",
					style: { width: "100%", boxSizing: "border-box", padding: "7px 9px", borderRadius: 6, border: "1px solid rgba(128,128,128,0.35)", background: "transparent", color: "inherit" },
					onChange: function (e) { props.onChange(e.target.value); }
				}),
				props.hint ? React.createElement("div", { style: { fontSize: 11, opacity: 0.55, marginTop: 2 } }, props.hint) : null
			);
		}

		function BaseUrlPresets(props) {
			var presets = props.presets || [];
			if (!presets.length || !React) return null;
			var opts = [{ id: "__custom", label: "自定义 / 当前值" }].concat(presets);
			return React.createElement("div", { style: { margin: "10px 0" } },
				React.createElement("label", { style: { display: "block", fontSize: 12, opacity: 0.8, marginBottom: 4 } }, "接入方式（预置请求地址）"),
				React.createElement("select", {
					value: "",
					style: { width: "100%", boxSizing: "border-box", padding: "7px 9px", borderRadius: 6, border: "1px solid rgba(128,128,128,0.35)", background: "transparent", color: "inherit" },
					onChange: function (e) { var id = e.target.value; var hit = null; for (var i = 0; i < presets.length; i++) if (presets[i].id === id) hit = presets[i]; if (hit && props.onPick) props.onPick(hit.baseUrl); }
				},
					opts.map(function (p, i) {
						var text = p.baseUrl ? p.label + "  " + p.baseUrl : p.label;
						return React.createElement("option", { key: p.id || i, value: p.id || "" }, text);
					})
				),
				React.createElement("div", { style: { fontSize: 11, opacity: 0.55, marginTop: 2 } }, "按量付费 Key 为 sk- 开头，Token Plan 为 tp-/ttp-；两套地址与 Key 不能混用，混用会 401。")
			);
		}

		function ModelListPanel(props) {
			var s1 = React.useState(null); var list = s1[0], setList = s1[1];
			var s2 = React.useState(false); var busy = s2[0], setBusy = s2[1];
			function load() {
				setBusy(true); setList(null);
				var url = "/mimo-config/models";
				if (props.baseUrl && props.baseUrl.trim() && props.baseUrl.trim().indexOf("http") === 0) url += "?base_url=" + encodeURIComponent(props.baseUrl.trim());
				fetch(url)
					.then(function (r) { return r.json(); })
					.then(function (r) { setList(r); })
					.catch(function (e) { setList({ ok: false, error: String((e && e.message) || e) }); })
					.finally(function () { setBusy(false); });
			}
			var btn = { padding: "7px 14px", borderRadius: 6, border: "none", background: "rgba(128,128,128,0.18)", color: "inherit", cursor: busy ? "wait" : "pointer", fontSize: 13 };
			return React.createElement("div", { style: { margin: "10px 0" } },
				React.createElement("div", { style: { display: "flex", gap: 8, alignItems: "center" } },
					React.createElement("button", { onClick: load, disabled: busy, style: btn }, busy ? "获取中…" : "获取模型列表"),
					list && list.ok ? React.createElement("span", { style: { fontSize: 12, opacity: 0.8 } }, "共 " + list.count + " 个 · " + list.baseUrl) : null,
					list && !list.ok ? React.createElement("span", { style: { fontSize: 12, color: "#e0a23c" } }, "失败: " + (list.error || "未知错误")) : null
				),
				list && list.ok ? React.createElement("div", { style: { fontSize: 12, marginTop: 6, lineHeight: 1.7, wordBreak: "break-all" } },
					(list.models || []).map(function (m) { return React.createElement("code", { key: m, style: { display: "inline-block", padding: "1px 6px", margin: "2px 4px 2px 0", borderRadius: 4, background: "rgba(128,128,128,0.14)" } }, m); })
				) : null
			);
		}

		function MimoForm(props) {
			var cfg = props.cfg || {};
			var states = {
				setKey: React.useState(""),
				setBaseUrl: React.useState(cfg.baseUrl || ""),
				setSearchModel: React.useState(cfg.searchModel || ""),
				setVisionModel: React.useState(cfg.visionModel || ""),
				setTtsModel: React.useState(cfg.ttsModel || ""),
				setVoiceDesignModel: React.useState(cfg.voiceDesignModel || ""),
				setVoiceCloneModel: React.useState(cfg.voiceCloneModel || ""),
				setAsrModel: React.useState(cfg.asrModel || ""),
				setOutputDir: React.useState(cfg.outputDir || ""),
				setBusy: React.useState(false),
				setMsg: React.useState("")
			};
			var key = states.setKey[0], setKey = states.setKey[1];
			var baseUrl = states.setBaseUrl[0], setBaseUrl = states.setBaseUrl[1];
			var searchModel = states.setSearchModel[0], setSearchModel = states.setSearchModel[1];
			var visionModel = states.setVisionModel[0], setVisionModel = states.setVisionModel[1];
			var ttsModel = states.setTtsModel[0], setTtsModel = states.setTtsModel[1];
			var voiceDesignModel = states.setVoiceDesignModel[0], setVoiceDesignModel = states.setVoiceDesignModel[1];
			var voiceCloneModel = states.setVoiceCloneModel[0], setVoiceCloneModel = states.setVoiceCloneModel[1];
			var asrModel = states.setAsrModel[0], setAsrModel = states.setAsrModel[1];
			var outputDir = states.setOutputDir[0], setOutputDir = states.setOutputDir[1];
			var busy = states.setBusy[0], setBusy = states.setBusy[1];
			var msg = states.setMsg[0], setMsg = states.setMsg[1];

			React.useEffect(function () {
				var c = props.cfg || {};
				setBaseUrl(c.baseUrl || "");
				setSearchModel(c.searchModel || "");
				setVisionModel(c.visionModel || "");
				setTtsModel(c.ttsModel || "");
				setVoiceDesignModel(c.voiceDesignModel || "");
				setVoiceCloneModel(c.voiceCloneModel || "");
				setAsrModel(c.asrModel || "");
				setOutputDir(c.outputDir || "");
			}, [props.cfg]);

			function onSave() {
				setBusy(true);
				setMsg("");
				fetch(saveUrl(), {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						apiKey: key.trim() ? key.trim() : null,
						baseUrl: baseUrl.trim() || null,
						searchModel: searchModel.trim() || null,
						visionModel: visionModel.trim() || null,
						ttsModel: ttsModel.trim() || null,
						voiceDesignModel: voiceDesignModel.trim() || null,
						voiceCloneModel: voiceCloneModel.trim() || null,
						asrModel: asrModel.trim() || null,
						outputDir: outputDir.trim() || null
					})
				})
					.then(function (r) { return r.json(); })
					.then(function (r) {
						if (r && r.ok) { setMsg("✔ 已保存"); setKey(""); if (props.onSaved) props.onSaved(r); }
						else setMsg("保存失败: " + ((r && r.error) || "未知错误"));
					})
					.catch(function (e) { setMsg("保存失败: " + String((e && e.message) || e)); })
					.finally(function () { setBusy(false); });
			}

			var btn = { padding: "7px 14px", borderRadius: 6, border: "none", background: "rgba(128,128,128,0.18)", color: "inherit", cursor: busy ? "wait" : "pointer", fontSize: 13 };

			return React.createElement("div", { style: { maxWidth: 560 } },
				React.createElement(Field, { label: "MiMo API Key（小米大模型开放平台，需开通 mimo-v2.5 系列）", value: key, type: "password", placeholder: cfg.configured ? "已保存 " + (cfg.keyMasked || "") + " —— 留空保持不变" : "粘贴你的 API Key", onChange: setKey }),
				React.createElement(BaseUrlPresets, { presets: cfg.baseUrlPresets || [], onPick: setBaseUrl }),
				React.createElement(Field, { label: "Base URL", value: baseUrl, placeholder: "https://api.xiaomimimo.com/v1（按量）或 https://token-plan-cn.xiaomimimo.com/v1（Token Plan）", onChange: setBaseUrl }),
				React.createElement(Field, { label: "搜索模型", value: searchModel, placeholder: "mimo-v2.6-pro", onChange: setSearchModel }),
				React.createElement(Field, { label: "视觉/音频/视频模型", value: visionModel, placeholder: "mimo-v2.6-flash", onChange: setVisionModel }),
				React.createElement(Field, { label: "语音转写模型(ASR)", value: asrModel, placeholder: "mimo-v2.5-asr", onChange: setAsrModel }),
				React.createElement(Field, { label: "语音合成模型", value: ttsModel, placeholder: "mimo-v2.5-tts", onChange: setTtsModel }),
				React.createElement(Field, { label: "音色设计模型", value: voiceDesignModel, placeholder: "mimo-v2.5-tts-voicedesign", onChange: setVoiceDesignModel }),
				React.createElement(Field, { label: "音色克隆模型", value: voiceCloneModel, placeholder: "mimo-v2.5-tts-voiceclone", onChange: setVoiceCloneModel }),
				React.createElement(Field, { label: "默认输出目录", value: outputDir, placeholder: "留空 = 默认输出目录", hint: "留空则保存到默认目录：TTS / 音色设计 / 音色克隆生成的音频写入 " + (cfg.defaultOutputDir || "<工作区>/MiMo-Generate") + "（绝对路径或工作区相对路径）", onChange: setOutputDir }),
				React.createElement(ModelListPanel, { baseUrl: baseUrl }),
				React.createElement("div", { style: { display: "flex", gap: 8, alignItems: "center", marginTop: 12 } },
					React.createElement("button", { onClick: onSave, disabled: busy, style: btn }, busy ? "保存中…" : "保存设置"),
					msg ? React.createElement("span", { style: { fontSize: 12, opacity: 0.85 } }, msg) : null
				)
			);
		}

		function MimoSection() {
			var states = {
				cfg: React.useState(null),
				loading: React.useState(true)
			};
			var cfg = states.cfg[0], setCfg = states.cfg[1];
			var loading = states.loading[0], setLoading = states.loading[1];
			React.useEffect(function () {
				var alive = true;
				fetch(statusUrl())
					.then(function (r) { return r.json(); })
					.then(function (r) { if (alive) { setCfg(r && r.ok ? r : null); setLoading(false); } })
					.catch(function () { if (alive) setLoading(false); });
				return function () { alive = false; };
			}, []);
			return React.createElement("div", { style: { maxWidth: 600, padding: "4px 0" } },
				React.createElement("div", { style: { fontSize: 16, fontWeight: 600, margin: "0 0 4px" } }, "小米 MiMo"),
				React.createElement("div", { style: { fontSize: 12, opacity: 0.7, marginBottom: 10 } }, "原生工具：mimo_web_search / mimo_understand_image / mimo_understand_audio / mimo_transcribe_audio / mimo_understand_video / mimo_tts / mimo_design_voice / mimo_clone_voice / mimo_list_models。按量付费与 Token Plan 是两套独立接入（地址与 Key 前缀必须匹配），下单选择后点「获取模型列表」可核对当前 Key 可见的模型。"),
				loading ? React.createElement("div", { style: { fontSize: 12, opacity: 0.6 } }, "加载中…")
					: React.createElement("div", null,
						React.createElement(StatusLine, { cfg: cfg }),
						React.createElement(MimoForm, { cfg: cfg, onSaved: setCfg })
					)
			);
		}

		var inject = ["slots"];

		function apply(ctx) {
			if (ctx.slots) {
				ctx.slots.inject("settings.section", function () {
					return ctx.slots.register(
						{ name: "settings.section", id: "mimo", order: 30, label: "MiMo" },
						function () { return React.createElement(MimoSection); }
					);
				});
				ctx.slots.inject("settings.plugin.item", function () {
					return ctx.slots.register(
						{ name: "settings.plugin.item", key: "@maimu/dsh-mimo-plugin" },
						function () {
							return React.createElement("div", { style: { padding: "4px 0" } },
								React.createElement("div", { style: { fontSize: 14, fontWeight: 600 } }, "dsh-mimo-plugin"),
								React.createElement("div", { style: { fontSize: 12, opacity: 0.75, marginTop: 4 } }, "小米 MiMo：联网搜索 / 图·音·视频理解 / ASR 转写 / 语音合成(TTS) / 音色设计 / 音色克隆 / 模型列表（9 个原生工具），音频默认输出到设置的默认目录。点击 设置 → MiMo 配置 API Key 与接入地址。")
							);
						}
					);
				});
			}
		}

		exports.apply = apply;
		exports.inject = inject;
		return module.exports;
	},
});
