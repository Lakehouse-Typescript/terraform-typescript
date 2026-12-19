package main

import (
	"context"
	"fmt"
	"os"

	"github.com/hashicorp/terraform-plugin-framework/action"
	actionschema "github.com/hashicorp/terraform-plugin-framework/action/schema"
	"github.com/hashicorp/terraform-plugin-framework/datasource"
	"github.com/hashicorp/terraform-plugin-framework/provider"
	"github.com/hashicorp/terraform-plugin-framework/provider/schema"
	"github.com/hashicorp/terraform-plugin-framework/providerserver"
	"github.com/hashicorp/terraform-plugin-framework/resource"
	"github.com/hashicorp/terraform-plugin-framework/types"
)

type fixtureProvider struct{}

func (*fixtureProvider) Metadata(_ context.Context, _ provider.MetadataRequest, res *provider.MetadataResponse) {
	res.TypeName = "test"
}

func (*fixtureProvider) Schema(_ context.Context, _ provider.SchemaRequest, res *provider.SchemaResponse) {
	res.Schema = schema.Schema{Attributes: map[string]schema.Attribute{
		"token": schema.StringAttribute{Optional: true, Sensitive: true},
	}}
}

func (*fixtureProvider) Configure(ctx context.Context, req provider.ConfigureRequest, res *provider.ConfigureResponse) {
	var config struct {
		Token types.String `tfsdk:"token"`
	}
	res.Diagnostics.Append(req.Config.Get(ctx, &config)...)
	res.ActionData = config.Token.ValueString()
}
func (*fixtureProvider) DataSources(context.Context) []func() datasource.DataSource { return nil }
func (*fixtureProvider) Resources(context.Context) []func() resource.Resource       { return nil }
func (*fixtureProvider) Actions(context.Context) []func() action.Action {
	return []func() action.Action{func() action.Action { return &recordAction{} }}
}

type recordAction struct{ token string }

func (a *recordAction) Configure(_ context.Context, req action.ConfigureRequest, _ *action.ConfigureResponse) {
	a.token, _ = req.ProviderData.(string)
}

func (*recordAction) Metadata(_ context.Context, _ action.MetadataRequest, res *action.MetadataResponse) {
	res.TypeName = "test_record"
}

func (*recordAction) Schema(_ context.Context, _ action.SchemaRequest, res *action.SchemaResponse) {
	res.Schema = actionschema.Schema{Attributes: map[string]actionschema.Attribute{
		"path":    actionschema.StringAttribute{Required: true},
		"message": actionschema.StringAttribute{Required: true},
		"fail":    actionschema.BoolAttribute{Optional: true},
	}}
}

func (a *recordAction) Invoke(ctx context.Context, req action.InvokeRequest, res *action.InvokeResponse) {
	var config struct {
		Path    types.String `tfsdk:"path"`
		Message types.String `tfsdk:"message"`
		Fail    types.Bool   `tfsdk:"fail"`
	}
	res.Diagnostics.Append(req.Config.Get(ctx, &config)...)
	if res.Diagnostics.HasError() {
		return
	}
	res.SendProgress(action.InvokeProgressEvent{Message: "recording " + config.Message.ValueString()})
	if config.Fail.ValueBool() {
		res.Diagnostics.AddError("Record failed", "The fixture action was asked to fail.")
		return
	}
	file, err := os.OpenFile(config.Path.ValueString(), os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0600)
	if err != nil {
		res.Diagnostics.AddError("Record failed", err.Error())
		return
	}
	defer file.Close()
	message := config.Message.ValueString()
	if a.token != "" {
		message = a.token
	}
	if _, err := fmt.Fprintln(file, message); err != nil {
		res.Diagnostics.AddError("Record failed", err.Error())
	}
}

func main() {
	version := 6
	if os.Getenv("FIXTURE_PROTOCOL") == "5" {
		version = 5
	}
	err := providerserver.Serve(context.Background(), func() provider.Provider { return &fixtureProvider{} }, providerserver.ServeOpts{
		Address: "registry.terraform.io/example/test", ProtocolVersion: version,
	})
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
