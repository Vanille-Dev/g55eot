// commands: Map name -> { description, run(userName) }
module.exports = async function startBot(commands) {
  const token = process.env.DISCORD_TOKEN;
  if (!token) throw new Error("Set the DISCORD_TOKEN variable first");
  let discord;
  try { discord = require("discord.js"); }
  catch { throw new Error("Install discord.js first: npm install discord.js"); }

  const client = new discord.Client({ intents: [discord.GatewayIntentBits.Guilds] });
  client.once("clientReady", async () => {
    await client.application.commands.set([...commands].map(([name, c]) => ({ name, description: c.description })));
    console.log("Discord bot ready");
  });
  client.on("interactionCreate", async (i) => {
    if (!i.isChatInputCommand() || !commands.has(i.commandName)) return;
    try {
      await i.deferReply();
      const answer = await commands.get(i.commandName).run(i.user.username);
      await i.editReply({ content: String(answer || "Done").slice(0, 2000), allowedMentions: { parse: [] } });
    } catch (err) {
      console.log("EOT bot error: " + err.message);
      await i.editReply("Command failed").catch(() => {});
    }
  });
  await client.login(token);
};
