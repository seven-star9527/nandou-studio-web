using System.IO;
using System.Net.Http;
using Newtonsoft.Json.Linq;
using SixLabors.ImageSharp;

namespace SwarmUI.WebAPI;

public static partial class StudioCloudAPI
{
    private const string GeminiImageModel = "gemini-nano-banana-2.1";
    private const int GeminiMaxReferences = 14;
    private const string GeminiInteractions = "https://generativelanguage.googleapis.com/v1beta/interactions";

    private static string GeminiKey(string model) => model == GeminiImageModel ? Key("GEMINI_API_KEY") : "";

    private static string GeminiRequestBody(JObject body, JArray references)
    {
        if (references.Count > GeminiMaxReferences) throw new ArgumentException("Google 官方 Nano Banana 最多支持 14 张参考图。");
        var input = new JArray(new JObject { ["type"] = "text", ["text"] = body["prompt"].DeepClone() });
        foreach (var reference in references)
        {
            string data = (string)reference;
            int separator = data.IndexOf(','); // ValidateRequest has already decoded and validated each reference.
            input.Add(new JObject { ["type"] = "image", ["mime_type"] = data[5..data.IndexOf(';')], ["data"] = data[(separator + 1)..] });
        }
        var format = new JObject { ["type"] = "image", ["mime_type"] = "image/jpeg", ["image_size"] = body["resolution"].DeepClone() };
        if ((string)body["size"] != "auto") format["aspect_ratio"] = body["size"].DeepClone();
        var payload = new JObject { ["model"] = GeminiImageModel, ["input"] = input, ["response_format"] = format, ["store"] = false };
        string json = payload.ToString(Newtonsoft.Json.Formatting.None);
        if (Encoding.UTF8.GetByteCount(json) > 20_000_000) throw new ArgumentException("Google 官方渠道的参考图请求过大，请压缩或减少参考图。");
        return json;
    }

    private static byte[] GeminiOutput(JObject payload)
    {
        if ((string)payload["status"] != "completed") throw new InvalidDataException("Gemini interaction did not complete");
        var content = (payload["steps"] as JArray ?? []).OfType<JObject>()
            .Where(step => (string)step["type"] == "model_output")
            .SelectMany(step => (step["content"] as JArray ?? []).OfType<JObject>());
        string data = (string)content.FirstOrDefault(part => (string)part["type"] == "image" && (string)part["mime_type"] == "image/jpeg")?["data"];
        if (string.IsNullOrEmpty(data) || data.Length > 90_000_000) throw new InvalidDataException("Missing or invalid Gemini image");
        byte[] bytes = Convert.FromBase64String(data);
        if (bytes.Length is 0 or > 67108864) throw new InvalidDataException("Invalid Gemini image size");
        return bytes;
    }

    private static async Task RunGeminiImages(HttpClient client, string user, JObject record, string key, string requestBody)
    {
        string id = (string)record["request_id"];
        int count = record["parameters"].Value<int>("n");
        var images = (JArray)record["images"];
        record["status"] = "submitting";
        record["submitted_utc"] = DateTime.UtcNow.ToString("o");
        record["reference_billing"] = true;
        record["credits_cost"] = 0;
        Save(user, record);

        string folder = Path.Combine(Root, "server/SwarmUI/src/wwwroot/studio-results");
        Directory.CreateDirectory(folder);
        using var deadline = new CancellationTokenSource(TimeSpan.FromMinutes(12));
        for (int index = 0; index < count; index++)
        {
            // Each call requests one image. Never retry a request with an uncertain outcome.
            using var request = new HttpRequestMessage(HttpMethod.Post, GeminiInteractions)
            {
                Content = new StringContent(requestBody, Encoding.UTF8, "application/json")
            };
            request.Headers.Add("x-goog-api-key", key);
            request.Headers.Add("Api-Revision", "2026-05-20");
            using var response = await client.SendAsync(request, deadline.Token);
            int status = (int)response.StatusCode;
            if (!response.IsSuccessStatusCode)
            {
                bool unknown = status is 408 or >= 500;
                record["status"] = unknown ? "outcome_unknown" : images.Count > 0 ? "completed" : "failed";
                record[images.Count > 0 && !unknown ? "result_warning" : "error"] = status switch
                {
                    401 or 403 => "Google 官方渠道拒绝访问，请管理员核对 API Key、项目和模型权限。",
                    402 => "Google 官方项目的预付余额不足，请在 AI Studio 核对当前 Key 对应项目的账单。",
                    429 => "Google 官方渠道的额度或请求频率受限，请在 AI Studio 核对限额。",
                    400 or 413 => "Google 官方渠道拒绝了输入，请检查参考图、尺寸及项目计费设置。",
                    _ => $"Google 官方渠道返回 HTTP {status}，请核对任务记录。"
                };
                break;
            }
            JObject payload = JObject.Parse(await response.Content.ReadAsStringAsync(deadline.Token));
            var item = new JObject { ["index"] = index };
            byte[] jpeg = GeminiOutput(payload);
            var info = Image.Identify(jpeg);
            if (info is null || (long)info.Width * info.Height > 32_000_000 || info.Metadata.DecodedImageFormat?.DefaultMimeType != "image/jpeg")
                throw new InvalidDataException("Invalid Gemini JPEG result");
            // Google returns JPEG; the Studio model's download format is PNG.
            using var picture = Image.Load(jpeg);
            using var png = new MemoryStream();
            await picture.SaveAsPngAsync(png, deadline.Token);
            await SaveImage(folder, id, item, png.ToArray(), "png");
            images.Add(item);
            Delivery(record);
            Save(user, record);
        }
        if (images.Count == count) record["status"] = "completed";
        if ((string)record["status"] == "completed") record["completed_utc"] = DateTime.UtcNow.ToString("o");
        Save(user, record);
    }
}
